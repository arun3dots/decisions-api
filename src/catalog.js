const DEFAULT_PAGE_SIZE = 24;

function valueAt(object, path) {
  return path.split('.').reduce((value, key) => value?.[key], object);
}

function pick(object, paths) {
  for (const path of paths) {
    const value = valueAt(object, path);
    if (value !== undefined && value !== null && value !== '') return value;
  }
}

function mimeTypeFor(item, imageUrl) {
  const explicit = pick(item, ['mimeType', 'mime_type', 'contentType', 'content_type']);
  if (['image/jpeg', 'image/png', 'image/webp'].includes(explicit)) return explicit;
  const pathname = new URL(imageUrl).pathname.toLowerCase();
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export function normalizePlan(item, index = 0) {
  if (!item || typeof item !== 'object') return null;
  const imageUrl = pick(item, ['imageUrl', 'image_url', 'floorPlanUrl', 'floor_plan_url', 'floorPlanImageUrl', 'floor_plan_image_url', 'image.url', 'url']);
  if (typeof imageUrl !== 'string') return null;
  let parsed;
  try { parsed = new URL(imageUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
  const id = String(pick(item, ['id', '_id', 'floorPlanId', 'floor_plan_id', 'uuid']) ?? imageUrl);
  return {
    id,
    title: String(pick(item, ['title', 'name', 'unitName', 'unit_name']) ?? `Floor plan ${index + 1}`),
    project: String(pick(item, ['projectName', 'project_name', 'project.name', 'project']) ?? ''),
    description: String(pick(item, ['description', 'summary']) ?? ''),
    imageUrl,
    mimeType: mimeTypeFor(item, imageUrl),
  };
}

export function encodePageToken(page, cursor = null) {
  return Buffer.from(JSON.stringify({ page, cursor })).toString('base64url');
}

export function decodePageToken(token) {
  if (!token) return { page: 1, cursor: null };
  try {
    const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(value.page) || value.page < 1 || (value.cursor !== null && typeof value.cursor !== 'string')) throw new Error();
    return value;
  } catch {
    throw new Error('Invalid page token');
  }
}

export function createCatalog({
  url = process.env.FLOOR_PLANS_API_URL,
  token = process.env.FLOOR_PLANS_API_TOKEN,
  pageParam = process.env.FLOOR_PLANS_PAGE_PARAM ?? 'page',
  limitParam = process.env.FLOOR_PLANS_LIMIT_PARAM ?? 'limit',
  cursorParam = process.env.FLOOR_PLANS_CURSOR_PARAM ?? 'cursor',
  fetchImpl = fetch,
} = {}) {
  return {
    configured: Boolean(url),
    async list(pageToken, { signal } = {}) {
      if (!url) throw new Error('FLOOR_PLANS_API_URL is not configured');
      const { page, cursor } = decodePageToken(pageToken);
      const endpoint = new URL(url);
      if (endpoint.protocol !== 'https:' && !(endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1')) {
        throw new Error('FLOOR_PLANS_API_URL must use HTTPS');
      }
      endpoint.searchParams.set(limitParam, String(DEFAULT_PAGE_SIZE));
      if (cursor !== null) endpoint.searchParams.set(cursorParam, cursor);
      else endpoint.searchParams.set(pageParam, String(page));
      const response = await fetchImpl(endpoint, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal,
      });
      if (!response.ok) throw new Error(`Floor plan API returned HTTP ${response.status}`);
      const payload = await response.json();
      const rawItems = Array.isArray(payload) ? payload : pick(payload, ['items', 'data.items', 'data.results', 'data', 'results', 'floorPlans', 'floor_plans']);
      if (!Array.isArray(rawItems)) throw new Error('Floor plan API response does not contain an items array');
      const items = rawItems.map(normalizePlan).filter(Boolean);
      const nextCursor = pick(payload, ['nextCursor', 'next_cursor', 'nextPageToken', 'pagination.nextCursor', 'pagination.next_cursor']);
      const explicitHasMore = pick(payload, ['hasMore', 'has_more', 'pagination.hasMore', 'pagination.has_more']);
      const totalPages = Number(pick(payload, ['totalPages', 'total_pages', 'pagination.totalPages', 'pagination.total_pages']));
      const hasMore = nextCursor != null || (typeof explicitHasMore === 'boolean' ? explicitHasMore : Number.isFinite(totalPages) && totalPages > 0 ? page < totalPages : rawItems.length === DEFAULT_PAGE_SIZE);
      return {
        items,
        nextPageToken: hasMore ? encodePageToken(page + 1, nextCursor == null ? null : String(nextCursor)) : null,
      };
    },
  };
}
