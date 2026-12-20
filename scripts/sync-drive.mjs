import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_FOLDER_ID = '1KULU1uoDLiIUvJqfQmpyRm915YlExrOy';
const SUPPORTED_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp']);
const SUPPORTED_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const RETRY_DELAYS_MS = [3000, 6000, 12000, 24000, 30000];

function parseArgs(argv) {
  const options = {
    folder: DEFAULT_FOLDER_ID,
    out: path.resolve(process.cwd(), 'data', 'drive-99A'),
    limit: 3,
    projects: [],
    maxSizeMb: 15,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--folder' && argv[i + 1]) options.folder = argv[++i];
    else if (arg === '--out' && argv[i + 1]) options.out = path.resolve(process.cwd(), argv[++i]);
    else if (arg === '--limit' && argv[i + 1]) options.limit = Number(argv[++i]);
    else if (arg === '--projects' && argv[i + 1]) {
      options.projects = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--max-size-mb' && argv[i + 1]) options.maxSizeMb = Number(argv[++i]);
  }
  return options;
}

function extractFolderId(value) {
  const match = value.match(/\/folders\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : value.trim();
}

function quoteWinArg(arg) {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runGdrive(args) {
  const isWin = process.platform === 'win32';
  const command = isWin ? 'cmd.exe' : 'gdrive';
  const finalArgs = isWin ? ['/d', '/s', '/c', ['gdrive', ...args.map(quoteWinArg)].join(' ')] : args;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const { stdout } = await execFileAsync(command, finalArgs, {
        maxBuffer: 20 * 1024 * 1024,
      });
      await sleep(600);
      return stdout;
    } catch (error) {
      const stderr = String(error.stderr || error.message || '');
      const isRateLimited = /rateLimitExceeded|RATE_LIMIT_EXCEEDED|Quota exceeded/i.test(stderr);
      if (!isRateLimited || attempt === RETRY_DELAYS_MS.length) {
        throw new Error(`gdrive ${args.join(' ')} failed: ${stderr.trim()}`);
      }
      const delay = RETRY_DELAYS_MS[attempt];
      console.warn(`Drive rate limit hit; retrying in ${delay / 1000}s...`);
      await sleep(delay);
    }
  }
}

function sanitizeName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'unnamed';
}

function isSupportedFile(item) {
  if (item.mimeType === 'application/vnd.google-apps.folder') return false;
  const ext = path.extname(item.name || '').toLowerCase();
  return SUPPORTED_EXTS.has(ext) || SUPPORTED_MIMES.has(item.mimeType);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const folderId = extractFolderId(options.folder);
  const maxBytes = options.maxSizeMb * 1024 * 1024;
  await mkdir(options.out, { recursive: true });

  console.log(`Listing Google Drive folder ${folderId}...`);
  const rootLimit = options.projects.length > 0 || options.limit === 0 ? 500 : Math.max(options.limit * 4, 50);
  const rawRoot = await runGdrive(['readonly', 'ls', folderId, '--json', '--max', String(rootLimit)]);
  const rootItems = JSON.parse(rawRoot);

  const folders = rootItems.filter((item) => item.mimeType === 'application/vnd.google-apps.folder');
  const directFiles = rootItems.filter(isSupportedFile);

  let selectedFolders = folders;
  if (options.projects.length > 0) {
    const wanted = options.projects.map((p) => p.toLowerCase());
    selectedFolders = folders.filter((folder) => {
      const lower = folder.name.toLowerCase();
      return wanted.some((w) => lower === w || lower.startsWith(w));
    });
  } else if (options.limit > 0) {
    selectedFolders = folders.slice(0, options.limit);
  }

  let downloaded = 0;
  let skipped = 0;
  let oversized = 0;

  async function syncFile(item, destDir) {
    const size = Number(item.size ?? 0);
    if (size > maxBytes) {
      oversized++;
      console.log(`  [skip >${options.maxSizeMb}MB] ${item.name} (${(size / (1024 * 1024)).toFixed(1)} MB)`);
      return;
    }
    const targetPath = path.join(destDir, sanitizeName(item.name));
    if (existsSync(targetPath)) {
      const localStat = await stat(targetPath);
      if (localStat.size > 0 && (!size || localStat.size === size)) {
        skipped++;
        console.log(`  [cached] ${item.name}`);
        return;
      }
    }
    console.log(`  [download] ${item.name} (${(size / 1024).toFixed(0)} KB)`);
    await runGdrive(['readonly', 'download', item.id, '--out', targetPath]);
    downloaded++;
  }

  for (const file of directFiles) {
    await syncFile(file, options.out);
  }

  for (const folder of selectedFolders) {
    const projectDir = path.join(options.out, sanitizeName(folder.name));
    await mkdir(projectDir, { recursive: true });
    console.log(`Syncing project ${folder.name} (${folder.id})...`);
    const rawChildren = await runGdrive(['readonly', 'ls', folder.id, '--json', '--max', '100']);
    const children = JSON.parse(rawChildren).filter(isSupportedFile);
    for (const file of children) {
      await syncFile(file, projectDir);
    }
  }

  console.log(`\nSync complete -> ${options.out}`);
  console.log(`  Projects synced: ${selectedFolders.length}`);
  console.log(`  Downloaded: ${downloaded}, Already cached: ${skipped}, Skipped (oversized): ${oversized}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
