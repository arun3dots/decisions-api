import { buildGruhaHeaders } from './gruha-projects-analyzer.js';
import { MAX_DOWNLOAD_BYTES, normalizeImageForAnalysis } from './image-resize.js';

const DEFAULT_PROJECT_ID = '4bef0d0e-3496-5fdd-a478-b91fba7d05d2';
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export function createGruhaCatalog({
  projectId = process.env.GRUHA_PROJECT_ID ?? DEFAULT_PROJECT_ID,
  origin = process.env.GRUHA_API_ORIGIN ?? 'https://beta.app.gruha.ai',
  cookie = process.env.GRUHA_SESSION_COOKIE,
  fetchImpl = fetch,
} = {}) {
  const imageSources = new Map();
  const root = new URL(origin);
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) throw new Error('Invalid GRUHA_PROJECT_ID');

  async function projectDetail() {
    const url = new URL(`/api/public/projects/${projectId}`, root);
    url.searchParams.set('unit_limit', '1');
    url.searchParams.set('unit_offset', '0');
    const response = await fetchImpl(url, { headers: buildGruhaHeaders({ accept: 'application/json' }, cookie) });
    if (!response.ok) throw new Error(`Gruha project API returned HTTP ${response.status}`);
    return response.json();
  }

  function addImage(items, seen, { id, title, url, mimeType, project }) {
    if (!id || !url || !IMAGE_TYPES.has(mimeType) || seen.has(id)) return;
    let source;
    try { source = new URL(url, root); } catch { return; }
    if (source.origin !== root.origin || source.pathname !== '/api/public/images') return;
    seen.add(id);
    imageSources.set(id, { url: source, mimeType });
    items.push({
      id,
      title,
      project,
      description: '',
      imageUrl: `/v1/floor-plans/images/${encodeURIComponent(id)}`,
      mimeType,
    });
  }

  async function refresh() {
    const detail = await projectDetail();
    const project = detail.project?.marketing_name ?? detail.project?.project_name ?? 'Gruha project';
    const items = [];
    const seen = new Set();
    for (const [index, image] of (detail.project?.floor_plan_images ?? []).entries()) {
      addImage(items, seen, {
        id: image.project_image_id ?? image.document_id,
        title: `Floor plan ${index + 1}`,
        url: image.signed_url ?? image.presigned_url ?? image.signedUrl,
        mimeType: image.content_type,
        project,
      });
    }
    for (const unit of detail.unit_types ?? []) {
      const media = unit.floor_plan_media;
      if (!media) continue;
      addImage(items, seen, {
        id: media.floor_plan_image_id,
        title: unit.unit_type_name ?? 'Unit floor plan',
        url: media.floor_plan_image_signed_url ?? media.floor_plan_image_url,
        mimeType: media.floor_plan_image_content_type ?? 'image/png',
        project,
      });
    }
    return items;
  }

  async function fetchImage(id, allowRefresh = true) {
    let source = imageSources.get(id);
    if (!source) {
      await refresh();
      source = imageSources.get(id);
    }
    if (!source) return null;
    const response = await fetchImpl(source.url, {
      headers: buildGruhaHeaders({ origin: root.origin, referer: `${root.origin}/`, accept: source.mimeType }, cookie),
    });
    if (response.status === 403 && allowRefresh) {
      await refresh();
      return fetchImage(id, false);
    }
    if (!response.ok) throw new Error(`Gruha image API returned HTTP ${response.status}`);
    const contentLength = Number(response.headers.get('content-length'));
    if (contentLength > MAX_DOWNLOAD_BYTES) throw new Error('Gruha image exceeds 50 MiB download limit');
    const rawBytes = Buffer.from(await response.arrayBuffer());
    if (rawBytes.length > MAX_DOWNLOAD_BYTES) throw new Error('Gruha image exceeds 50 MiB download limit');
    const rawMimeType = response.headers.get('content-type')?.split(';')[0] ?? source.mimeType;
    if (!IMAGE_TYPES.has(rawMimeType)) throw new Error('Gruha image has an unsupported MIME type');
    const { bytes, mimeType } = normalizeImageForAnalysis(rawBytes, rawMimeType);
    return { bytes, mimeType };
  }

  return {
    configured: true,
    scope: 'Single project',
    async list(pageToken) {
      if (pageToken) return { items: [], nextPageToken: null };
      return { items: await refresh(), nextPageToken: null };
    },
    getImage: fetchImage,
  };
}
