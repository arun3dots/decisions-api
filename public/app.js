const $ = (selector) => document.querySelector(selector);
const state = {
  mode: 'browse',
  intelJob: null, intelJobId: null, intelPollTimer: null, intelSequence: 0, intelPage: 1,
  catalog: [],
  nextPageToken: null,
  catalogLoading: false,
  catalogHasMore: true,
  catalogError: null,
  catalogTotal: null,
  search: null,
  searchId: null,
  threshold: 0.75,
  pollTimer: null,
  searchSequence: 0,
  searchOnlyFloorPlans: false,
  audit: null,
  auditId: null,
  auditPollTimer: null,
  auditSequence: 0,
  auditMap: new Map(),
  floorPlanFilter: 'all',
  fpThreshold: 0.5,
  hideMultiPlan: false,
  qualityMin: 0,
  projectsJob: null,
  projectsJobId: null,
  projectsPollTimer: null,
  projectsSequence: 0,
  projectsPage: 1,
  projectTypeFilter: 'all',
  projectFlagFilter: 'all',
  reraJob: null,
  reraJobId: null,
  reraPollTimer: null,
  reraSequence: 0,
  reraPage: 1,
  reraCategoryFilter: 'all',
  reraMethodFilter: 'all',
  catalogScope: null,
  pageSize: 24,
  browsePage: 1,
  searchPage: 1,
  auditPage: 1,
};

let activePageHandler = null;
let currentPageNumber = 1;

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function setNotice(message) {
  const element = $('#notice');
  element.textContent = message || '';
  element.hidden = !message;
}

function showEmpty(title, description) {
  $('#empty-title').textContent = title;
  $('#empty-description').textContent = description;
  $('#empty-state').hidden = false;
}

function scrollCollectionTop() {
  $('.collection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function buildPageList(currentPage, totalPages) {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }
  const visible = new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1]);
  const sorted = [...visible].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  const result = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) result.push('...');
    result.push(sorted[i]);
  }
  return result;
}

function renderPagination({ currentPage, totalItems, pageItemCount, totalPages, hasNext, onPageChange }) {
  const bar = $('#pagination');
  if (totalItems === 0 && !hasNext) {
    bar.hidden = true;
    activePageHandler = null;
    return;
  }
  bar.hidden = false;
  activePageHandler = onPageChange;
  currentPageNumber = currentPage;

  const start = (currentPage - 1) * state.pageSize + 1;
  const end = start + pageItemCount - 1;
  if (pageItemCount === 0 && hasNext) {
    $('#pagination-summary').textContent = 'Loading page…';
  } else if (totalPages !== null) {
    $('#pagination-summary').textContent = `Showing ${start}–${end} of ${totalItems} · Page ${currentPage} of ${totalPages}`;
  } else {
    $('#pagination-summary').textContent = `Showing ${start}–${end} · Page ${currentPage}`;
  }

  const numbers = $('#page-numbers');
  numbers.replaceChildren();
  const pageTokens = totalPages !== null ? buildPageList(currentPage, totalPages) : [currentPage];
  for (const token of pageTokens) {
    if (token === '...') {
      const ellipsis = document.createElement('span');
      ellipsis.className = 'page-ellipsis';
      ellipsis.textContent = '…';
      numbers.append(ellipsis);
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-button';
    button.textContent = String(token);
    if (token === currentPage) {
      button.setAttribute('aria-current', 'page');
    } else {
      button.addEventListener('click', () => {
        onPageChange(token);
        scrollCollectionTop();
      });
    }
    numbers.append(button);
  }

  $('#page-prev').disabled = currentPage <= 1;
  $('#page-next').disabled = totalPages !== null ? currentPage >= totalPages : !hasNext;
}

function syncProjectTypeOptions(results) {
  const select = $('#project-type-filter');
  const current = state.projectTypeFilter;
  const types = [...new Set(results.map((item) => item.imageType).filter(Boolean))].sort();
  select.replaceChildren();
  const allOption = document.createElement('option');
  allOption.value = 'all';
  allOption.textContent = 'All types';
  select.append(allOption);
  for (const type of types) {
    const option = document.createElement('option');
    option.value = type;
    option.textContent = type;
    select.append(option);
  }
  select.value = types.includes(current) ? current : 'all';
  state.projectTypeFilter = select.value;
}

function createCard(plan, mode) {
  const isProjects = mode === 'projects';
  const card = document.createElement('article');
  card.className = 'card';
  const media = document.createElement('a');
  media.className = 'card-media';
  media.href = plan.imageUrl;
  media.target = '_blank';
  media.rel = 'noopener noreferrer';
  const labelText = isProjects ? `${plan.projectName} ${plan.imageType}` : plan.title;
  media.setAttribute('aria-label', `Open ${labelText} image`);
  const image = document.createElement('img');
  image.src = plan.imageUrl;
  image.alt = labelText;
  image.loading = 'lazy';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => media.classList.add('image-error'));
  media.append(image);
  const fallback = document.createElement('span');
  fallback.className = 'image-fallback';
  fallback.textContent = 'Image preview unavailable';
  media.append(fallback);

  const auditEntry = mode === 'audit' ? plan : state.auditMap.get(plan.id);
  if (isProjects) {
    const badge = document.createElement('span');
    const opsBadgeMap = {
      FLOOR_PLAN_GOOD_SINGLE: ['match-badge', 'Good floor plan'],
      FLOOR_PLAN_BAD_QUALITY: ['match-badge non-plan', 'Blurry / bad floor plan'],
      FLOOR_PLAN_MULTIPLE_COMBINED: ['match-badge non-plan', 'Multi-plan floor plan'],
      FLOOR_PLAN_NEEDS_REVIEW: ['match-badge', 'Review floor plan'],
      NOT_FLOOR_PLAN: ['match-badge non-plan', 'Not a floor plan'],
    };
    const mapped = opsBadgeMap[plan.opsCategory];
    if (mapped) {
      badge.className = mapped[0];
      badge.textContent = mapped[1];
    } else if (plan.poorQuality) {
      badge.className = 'match-badge non-plan';
      badge.textContent = `Poor quality ${Math.round((plan.poorQualityProb ?? 0) * 100)}%`;
    } else if (plan.clearSingleImage) {
      badge.className = 'match-badge';
      badge.textContent = `Clear single ${Math.round((plan.clearSingleImageProb ?? 0) * 100)}%`;
    } else {
      badge.className = 'match-badge non-plan';
      badge.textContent = `Not clear single ${Math.round((plan.clearSingleImageProb ?? 0) * 100)}%`;
    }
    media.append(badge);
    if (plan.multiplePlansCombined) {
      const multi = document.createElement('span');
      multi.className = 'secondary-badge';
      multi.textContent = 'Multiple combined';
      media.append(multi);
    }
  } else if (mode === 'search') {
    const badge = document.createElement('span');
    badge.className = 'match-badge';
    badge.textContent = `${Math.round(plan.probability * 100)}% match`;
    media.append(badge);
  } else if (auditEntry) {
    const isPlan = auditEntry.isFloorPlan >= state.fpThreshold;
    const badge = document.createElement('span');
    badge.className = isPlan ? 'match-badge' : 'match-badge non-plan';
    badge.textContent = isPlan
      ? `Floor plan ${Math.round(auditEntry.isFloorPlan * 100)}%`
      : `Not a floor plan ${Math.round(auditEntry.isFloorPlan * 100)}%`;
    media.append(badge);
    if (auditEntry.hasMultiplePlans >= 0.5) {
      const multi = document.createElement('span');
      multi.className = 'secondary-badge';
      multi.textContent = 'Multi-plan';
      media.append(multi);
    }
  }

  const body = document.createElement('div');
  body.className = 'card-body';
  const kicker = document.createElement('div');
  kicker.className = 'card-kicker';
  kicker.textContent = isProjects ? `${plan.projectName} · ${plan.imageType}` : plan.project || 'FLOOR PLAN';
  const title = document.createElement('h3');
  title.className = 'card-title';
  if (isProjects) {
    title.title = plan.imageId;
    title.textContent = `Image ${plan.imageId.slice(0, 8)}…`;
  } else {
    title.title = plan.title;
    title.textContent = plan.title;
  }
  body.append(kicker, title);

  const descriptionText = isProjects ? `Project ID: ${plan.projectId}` : plan.description;
  if (descriptionText) {
    const description = document.createElement('p');
    description.className = 'card-description';
    description.title = descriptionText;
    description.textContent = descriptionText;
    body.append(description);
  }

  const footer = document.createElement('div');
  footer.className = 'card-footer';
  const left = document.createElement('span');
  if (isProjects) {
    const verdict = plan.qualityVerdict || (plan.poorQuality ? 'BAD_QUALITY' : 'GOOD_QUALITY');
    const readable = plan.visualQualityLabel ? ` (${plan.visualQualityLabel})` : '';
    left.textContent = `${verdict}${readable} · ${Number(plan.visualQualityScore ?? 0).toFixed(1)}/2`;
  } else if (mode === 'search') {
    left.textContent = `Confidence ${Math.round((plan.confidence ?? 0) * 100)}%`;
  } else if (auditEntry) {
    const shortLabel = auditEntry.visualQualityLabel === 'Partially readable' ? 'Partial' : auditEntry.visualQualityLabel;
    left.textContent = `${shortLabel} · ${auditEntry.visualQualityScore.toFixed(1)}/2`;
  } else {
    left.textContent = 'Catalog image';
  }
  const open = document.createElement('a');
  open.href = plan.imageUrl;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = isProjects ? 'View image ↗' : 'View full plan ↗';
  footer.append(left, open);
  body.append(footer);
  card.append(media, body);
  return card;
}

function syncReraCategoryOptions(results) {
  const select = $('#rera-category-filter');
  const current = state.reraCategoryFilter;
  const counts = new Map();
  for (const item of results) {
    const group = item.categoryGroup || 'Other Document';
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  const groups = [...counts.keys()].sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
  select.replaceChildren();
  const allOption = document.createElement('option');
  allOption.value = 'all';
  allOption.textContent = `All categories (${results.length})`;
  select.append(allOption);
  for (const group of groups) {
    const option = document.createElement('option');
    option.value = group;
    option.textContent = `${group} (${counts.get(group)})`;
    select.append(option);
  }
  select.value = groups.includes(current) ? current : 'all';
  state.reraCategoryFilter = select.value;
}

function createReraCard(doc) {
  const card = document.createElement('article');
  card.className = 'card rera-card';

  const head = document.createElement('div');
  head.className = 'rera-card-head';
  const badge = document.createElement('span');
  const isBroken = doc.categoryGroup === 'Broken / Empty File';
  const isPlaceholder = doc.categoryGroup === 'Placeholder / Not Applicable';
  const isAi = String(doc.classificationMethod || '').startsWith('gemini_');
  badge.className = `rera-badge${isBroken ? ' broken' : isPlaceholder ? ' placeholder' : isAi ? ' ai' : ''}`;
  badge.textContent = doc.documentType || doc.categoryGroup || 'Other Document';
  badge.title = `${doc.categoryGroup || ''} — ${doc.documentType || ''}`;

  const size = document.createElement('span');
  size.className = 'rera-size';
  size.textContent = doc.fileSize || doc.tier || '';
  head.append(badge, size);

  const body = document.createElement('div');
  body.className = 'card-body';
  const kicker = document.createElement('div');
  kicker.className = 'card-kicker';
  kicker.textContent = `${doc.projectName} · ${doc.tier || 'rera'}`;

  const title = document.createElement('h3');
  title.className = 'card-title';
  const cleanLabel = String(doc.documentLabel || doc.documentId).replace(/^RERA\s*:\s*/i, '');
  title.title = doc.documentLabel || doc.documentId;
  title.textContent = cleanLabel;

  const description = document.createElement('p');
  description.className = 'card-description';
  description.title = doc.projectId;
  description.textContent = `Project: ${doc.projectId}`;

  const metaRow = document.createElement('div');
  metaRow.className = 'rera-meta-row';
  const methodSpan = document.createElement('span');
  const pct = typeof doc.confidence === 'number' ? ` · ${Math.round(doc.confidence * 100)}%` : '';
  methodSpan.textContent = `${doc.classificationMethod || 'rule'}${pct}`;
  const mimeSpan = document.createElement('span');
  mimeSpan.textContent = doc.contentType || '';
  metaRow.append(methodSpan, mimeSpan);

  const footer = document.createElement('div');
  footer.className = 'card-footer';
  const left = document.createElement('span');
  left.textContent = doc.categoryGroup || doc.source || 'rera';
  const open = document.createElement('a');
  open.href = doc.fileUrl;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = 'Open RERA file ↗';
  footer.append(left, open);

  body.append(kicker, title, description, metaRow, footer);
  card.append(head, body);
  return card;
}

function render() {
  const isSearch = state.mode === 'search';
  const isAudit = state.mode === 'audit';
  const isProjects = state.mode === 'projects';
  const isRera = state.mode === 'rera';
  const isIntel = state.mode === 'intel';
  $('#intel-tab').setAttribute('aria-selected', String(isIntel));
  $('#intel-tab').disabled = !state.intelJob;
  $('#intel-progress').hidden = !isIntel || state.intelJob?.status !== 'running';
  $('#intel-filter-bar').hidden = !isIntel || !state.intelJob;
  $('#analyze-intel-btn').disabled = state.intelJob?.status === 'running';
  $('#intel-export-csv').disabled = !state.intelJobId;
  $('#intel-export-summary-csv').disabled = !state.intelJobId;
  $('#intel-export-json').disabled = !state.intelJobId;
  const isBrowse = state.mode === 'browse';

  $('#browse-tab').setAttribute('aria-selected', String(isBrowse));
  $('#results-tab').setAttribute('aria-selected', String(isSearch));
  $('#audit-tab').setAttribute('aria-selected', String(isAudit));
  $('#projects-tab').setAttribute('aria-selected', String(isProjects));
  $('#rera-tab').setAttribute('aria-selected', String(isRera));
  $('#results-tab').disabled = !state.search;
  $('#audit-tab').disabled = !state.audit;
  $('#projects-tab').disabled = !state.projectsJob;
  $('#rera-tab').disabled = !state.reraJob;

  $('#search-progress').hidden = !isSearch || state.search?.status !== 'running';
  $('#audit-progress').hidden = !isAudit || state.audit?.status !== 'running';
  $('#projects-progress').hidden = !isProjects || state.projectsJob?.status !== 'running';
  $('#rera-progress').hidden = !isRera || state.reraJob?.status !== 'running';
  $('#filter-bar').hidden = !isSearch || !state.search;
  $('#audit-filter-bar').hidden = !isAudit || !state.audit;
  $('#projects-filter-bar').hidden = !isProjects || !state.projectsJob;
  $('#rera-filter-bar').hidden = !isRera || !state.reraJob;

  const hasAuditScores = state.auditMap.size > 0;
  $('#search-only-floor-plans').disabled = !hasAuditScores;
  $('#export-csv').disabled = !state.auditId || !(state.audit?.results?.length);
  $('#export-json').disabled = !state.auditId || !(state.audit?.results?.length);
  $('#start-audit-btn').disabled = state.audit?.status === 'running';
  $('#start-audit-btn').textContent = state.audit?.status === 'running' ? 'Auditing…' : 'Run quality audit';

  $('#projects-export-csv').disabled = !state.projectsJobId || !(state.projectsJob?.results?.length);
  $('#projects-export-json').disabled = !state.projectsJobId || !(state.projectsJob?.results?.length);
  const isProjectsRunning = state.projectsJob?.status === 'running';
  const isPolygonRunning = isProjectsRunning && state.projectsJob?.onlyWithPolygon;
  $('#analyze-projects-btn').disabled = isProjectsRunning;
  $('#analyze-projects-btn').textContent = isProjectsRunning && !isPolygonRunning ? 'Analyzing projects…' : 'Analyze all projects';
  $('#analyze-polygon-floor-plans-btn').disabled = isProjectsRunning;
  $('#analyze-polygon-floor-plans-btn').textContent = isPolygonRunning ? 'Analyzing polygon plans…' : 'Analyze polygon floor plans';

  $('#rera-export-csv').disabled = !state.reraJobId || !(state.reraJob?.results?.length);
  $('#rera-export-json').disabled = !state.reraJobId || !(state.reraJob?.results?.length);
  const isReraRunning = state.reraJob?.status === 'running';
  $('#analyze-rera-btn').disabled = isReraRunning;
  $('#analyze-rera-btn').textContent = isReraRunning ? 'Analyzing RERA…' : 'Analyze RERA files';

  const gallery = $('#gallery');
  gallery.replaceChildren();
  $('#empty-state').hidden = true;

  if (isIntel) { renderIntel(gallery); return; }

  if (isRera) {
    const job = state.reraJob;
    const allResults = job?.results || [];
    syncReraCategoryOptions(allResults);
    const filtered = allResults.filter((item) => {
      if (state.reraCategoryFilter !== 'all' && item.categoryGroup !== state.reraCategoryFilter) return false;
      if (state.reraMethodFilter === 'rules' && String(item.classificationMethod || '').startsWith('gemini_')) return false;
      if (state.reraMethodFilter === 'ai' && !String(item.classificationMethod || '').startsWith('gemini_')) return false;
      return true;
    });
    const totalPages = Math.max(1, Math.ceil(filtered.length / state.pageSize));
    state.reraPage = Math.min(state.reraPage, totalPages);
    const start = (state.reraPage - 1) * state.pageSize;
    const pageItems = filtered.slice(start, start + state.pageSize);

    const summary = job?.categorySummary;
    const nonEmptyCategories = Object.values(summary?.groupCounts || {}).filter((n) => n > 0).length;
    $('#rera-tab-count').textContent = allResults.length ? `(${allResults.length})` : '';
    const projectProgress = job?.projectsTotal ? `${job.projectsCompleted}/${job.projectsTotal} projects` : 'Listing projects…';
    const resumedSuffix = job?.filesSkippedCached ? ` · ${job.filesSkippedCached} skipped (resumed)` : '';
    $('#collection-meta').textContent = job
      ? `${projectProgress} · ${job.filesProcessed} RERA files (${job.filesClassifiedByRule || 0} rules, ${job.filesClassifiedByAi || 0} AI)${resumedSuffix} · ${job.totalInputTokens ?? 0} tokens`
      : 'Starting RERA analysis…';
    $('#rera-progress-title').textContent = job?.currentProjectName
      ? `Scanning RERA docs: ${job.currentProjectName} (${job.projectsCompleted + 1}/${job.projectsTotal || '?'})`
      : 'Fetching Gruha project listing…';
    $('#rera-progress-detail').textContent = `${job?.filesProcessed || 0}/${job?.filesDiscovered || 0} files checked (${job?.filesClassifiedByRule || 0} rules, ${job?.filesClassifiedByAi || 0} AI)${resumedSuffix} · ${job?.filesFailed || 0} failed`;

    const summaryPill = $('#rera-summary-pill');
    if (job) {
      summaryPill.textContent = `${summary?.projectsWithReraFiles ?? 0} projects w/ RERA · ${nonEmptyCategories} categories found`;
      summaryPill.hidden = false;
    } else {
      summaryPill.hidden = true;
    }

    const csvPill = $('#rera-csv-path');
    if (job?.csvFileName) {
      csvPill.textContent = `Saved: reports/${job.csvFileName}`;
      csvPill.hidden = false;
    } else {
      csvPill.hidden = true;
    }

    const noticeMsg = job?.status === 'failed'
      ? job.error || 'RERA files analysis failed.'
      : job?.filesFailed || job?.projectsFailed
        ? `${job.projectsFailed} projects and ${job.filesFailed} RERA files failed (recorded in CSV).`
        : '';
    setNotice(noticeMsg);

    if (pageItems.length) gallery.append(...pageItems.map((doc) => createReraCard(doc)));
    else if (job?.status === 'running') {
      showEmpty('Categorizing Gruha RERA documents…', 'Classified RERA certificates, NOCs, land deeds, financial reports, and floor plans will appear here.');
    } else {
      showEmpty('No RERA documents match these filters', 'Try switching Category or Method back to All.');
    }
    renderPagination({
      currentPage: state.reraPage,
      totalItems: filtered.length,
      pageItemCount: pageItems.length,
      totalPages,
      hasNext: state.reraPage < totalPages,
      onPageChange: (page) => {
        state.reraPage = page;
        render();
      },
    });
    return;
  }

  if (isProjects) {
    const job = state.projectsJob;
    const allResults = job?.results || [];
    syncProjectTypeOptions(allResults);
    const filtered = allResults.filter((item) => {
      if (state.projectTypeFilter !== 'all' && item.imageType !== state.projectTypeFilter) return false;
      if (state.projectFlagFilter === 'floor-plans-all' && item.isFloorPlan !== true) return false;
      if (state.projectFlagFilter === 'fp-good-single' && item.opsCategory !== 'FLOOR_PLAN_GOOD_SINGLE') return false;
      if (state.projectFlagFilter === 'fp-bad-quality' && item.opsCategory !== 'FLOOR_PLAN_BAD_QUALITY') return false;
      if (state.projectFlagFilter === 'fp-multi-plan' && item.opsCategory !== 'FLOOR_PLAN_MULTIPLE_COMBINED') return false;
      if (state.projectFlagFilter === 'fp-needs-review' && item.opsCategory !== 'FLOOR_PLAN_NEEDS_REVIEW') return false;
      if (state.projectFlagFilter === 'not-floor-plan' && item.isFloorPlan !== false) return false;
      if (state.projectFlagFilter === 'poor-quality' && !item.poorQuality) return false;
      return true;
    });
    const totalPages = Math.max(1, Math.ceil(filtered.length / state.pageSize));
    state.projectsPage = Math.min(state.projectsPage, totalPages);
    const start = (state.projectsPage - 1) * state.pageSize;
    const pageItems = filtered.slice(start, start + state.pageSize);

    const summary = job?.projectSummary;
    const goodProjectCount = summary?.projectsWithGoodFloorPlans ?? 0;
    $('#projects-tab-count').textContent = allResults.length ? `(${allResults.length})` : '';
    const projectProgress = job?.projectsTotal ? `${job.projectsCompleted}/${job.projectsTotal} projects` : 'Listing projects…';
    const resumedSuffix = job?.imagesSkippedCached ? ` · ${job.imagesSkippedCached} skipped (resumed)` : '';
    const polygonSuffix = job?.onlyWithPolygon
      ? ` · ${goodProjectCount} good floor-plan projects`
      : '';
    $('#collection-meta').textContent = job
      ? `${projectProgress}${polygonSuffix} · ${job.imagesScanned} images checked${resumedSuffix} · ${job.totalInputTokens ?? 0} tokens`
      : 'Starting projects analysis…';
    $('#projects-progress-title').textContent = job?.currentProjectName
      ? `Analyzing ${job.currentProjectName} (${job.projectsCompleted + 1}/${job.projectsTotal || '?'})`
      : 'Fetching Gruha project listing…';
    const skippedPolyNote = job?.projectsSkippedNoPolygon ? ` · ${job.projectsSkippedNoPolygon} skipped (has_polygon=false)` : '';
    $('#projects-progress-detail').textContent = `${job?.imagesScanned || 0}/${job?.imagesDiscovered || 0} images checked${resumedSuffix}${skippedPolyNote} · ${goodProjectCount} good projects · ${job?.skippedNonImages || 0} PDFs skipped · ${job?.imagesFailed || 0} failed`;

    const summaryPill = $('#projects-summary-pill');
    if (job) {
      summaryPill.textContent = `Good floor-plan projects: ${goodProjectCount} / ${job.projectsCompleted ?? 0} checked${skippedPolyNote}`;
      summaryPill.hidden = false;
    } else {
      summaryPill.hidden = true;
    }

    const csvPill = $('#projects-csv-path');
    if (job?.csvFileName) {
      csvPill.textContent = `Saved: reports/${job.csvFileName}`;
      csvPill.hidden = false;
    } else {
      csvPill.hidden = true;
    }

    const noticeMsg = job?.status === 'failed'
      ? job.error || 'Projects analysis failed.'
      : job?.imagesFailed || job?.projectsFailed
        ? `${job.projectsFailed} projects and ${job.imagesFailed} images failed to score (recorded in CSV).`
        : '';
    setNotice(noticeMsg);

    if (pageItems.length) gallery.append(...pageItems.map((plan) => createCard(plan, 'projects')));
    else if (job?.status === 'running') {
      showEmpty(
        job.onlyWithPolygon ? 'Analyzing polygon project floor plans…' : 'Analyzing Gruha project images…',
        job.onlyWithPolygon
          ? 'Floor-plan scores for projects with has_polygon=true will appear here as each project finishes.'
          : 'Evaluated elevations, masterplans, and amenities will appear here as each project finishes.',
      );
    } else showEmpty('No project images match these filters', 'Try switching Category or Classification back to All.');
    renderPagination({
      currentPage: state.projectsPage,
      totalItems: filtered.length,
      pageItemCount: pageItems.length,
      totalPages,
      hasNext: state.projectsPage < totalPages,
      onPageChange: (page) => {
        state.projectsPage = page;
        render();
      },
    });
    return;
  }

  if (isSearch) {
    const search = state.search;
    const results = (search?.results || [])
      .filter((plan) => plan.probability >= state.threshold)
      .filter((plan) => {
        if (!state.searchOnlyFloorPlans) return true;
        const audited = state.auditMap.get(plan.id);
        return !audited || audited.isFloorPlan >= state.fpThreshold;
      })
      .sort((a, b) => b.probability - a.probability);
    const totalPages = Math.max(1, Math.ceil(results.length / state.pageSize));
    state.searchPage = Math.min(state.searchPage, totalPages);
    const start = (state.searchPage - 1) * state.pageSize;
    const pageItems = results.slice(start, start + state.pageSize);

    $('#results-tab-count').textContent = results.length ? `(${results.length})` : '';
    $('#collection-meta').textContent = search ? `${search.scanned} checked · ${results.length} matches` : 'Starting search…';
    $('#progress-title').textContent = `Checking floor plans for “${search?.query || ''}”`;
    $('#progress-detail').textContent = `${search?.scanned || 0} checked${search?.failed ? ` · ${search.failed} could not be scored` : ''}`;
    setNotice(
      search?.status === 'failed'
        ? search.error || 'Search stopped because the catalog could not be read.'
        : search?.truncated
          ? 'The configured scan limit was reached. The results include only the plans checked so far.'
          : search?.failed
            ? `${search.failed} floor plans could not be scored. The results may be incomplete.`
            : '',
    );
    if (pageItems.length) gallery.append(...pageItems.map((plan) => createCard(plan, 'search')));
    else if (search?.status === 'running') showEmpty('Looking through the library…', 'Matching plans will appear here as they are checked.');
    else showEmpty('No matches at this threshold', 'Lower the match threshold, uncheck floor-plan filtering, or try a different description.');
    renderPagination({
      currentPage: state.searchPage,
      totalItems: results.length,
      pageItemCount: pageItems.length,
      totalPages,
      hasNext: state.searchPage < totalPages,
      onPageChange: (page) => {
        state.searchPage = page;
        render();
      },
    });
    return;
  }

  if (isAudit) {
    const audit = state.audit;
    const allResults = audit?.results || [];
    const floorPlanCount = allResults.filter((item) => item.isFloorPlan >= state.fpThreshold).length;
    const nonPlanCount = allResults.length - floorPlanCount;
    const filtered = allResults
      .filter((item) => {
        const isPlan = item.isFloorPlan >= state.fpThreshold;
        if (state.floorPlanFilter === 'floor-plans' && !isPlan) return false;
        if (state.floorPlanFilter === 'non-floor-plans' && isPlan) return false;
        if (state.hideMultiPlan && item.hasMultiplePlans >= 0.5) return false;
        if (item.visualQualityScore < state.qualityMin) return false;
        return true;
      })
      .sort((a, b) => b.isFloorPlan - a.isFloorPlan || b.visualQualityScore - a.visualQualityScore);
    const totalPages = Math.max(1, Math.ceil(filtered.length / state.pageSize));
    state.auditPage = Math.min(state.auditPage, totalPages);
    const start = (state.auditPage - 1) * state.pageSize;
    const pageItems = filtered.slice(start, start + state.pageSize);

    $('#audit-tab-count').textContent = allResults.length ? `(${floorPlanCount}/${allResults.length})` : '';
    $('#collection-meta').textContent = audit
      ? `${floorPlanCount} floor plans · ${nonPlanCount} filtered out · ${audit.totalInputTokens ?? 0} input tokens`
      : 'Starting audit…';
    $('#audit-progress-title').textContent = 'Running Gemini Decisions quality audit';
    $('#audit-progress-detail').textContent = `${audit?.scanned || 0} checked · ${floorPlanCount} floor plans · ${nonPlanCount} filtered out${audit?.failed ? ` · ${audit.failed} failed` : ''}`;
    setNotice(
      audit?.status === 'failed'
        ? audit.error || 'Quality audit stopped because the catalog could not be read.'
        : audit?.truncated
          ? 'The configured audit scan limit was reached. Results include only the items checked so far.'
          : audit?.failed
            ? `${audit.failed} items could not be analyzed.`
            : '',
    );
    if (pageItems.length) gallery.append(...pageItems.map((plan) => createCard(plan, 'audit')));
    else if (audit?.status === 'running') showEmpty('Auditing your floor plans…', 'Quality scores and is_floor_plan flags will appear here as items complete.');
    else showEmpty('No items match these filters', 'Try switching the Show filter to All items or adjusting the floor-plan threshold.');
    renderPagination({
      currentPage: state.auditPage,
      totalItems: filtered.length,
      pageItemCount: pageItems.length,
      totalPages,
      hasNext: state.auditPage < totalPages,
      onPageChange: (page) => {
        state.auditPage = page;
        render();
      },
    });
    return;
  }

  const totalItems = state.catalogTotal ?? state.catalog.length;
  const knownTotalPages = state.catalogTotal !== null
    ? Math.max(1, Math.ceil(state.catalogTotal / state.pageSize))
    : state.catalogHasMore
      ? null
      : Math.max(1, Math.ceil(state.catalog.length / state.pageSize));
  if (knownTotalPages !== null) state.browsePage = Math.min(state.browsePage, knownTotalPages);
  const start = (state.browsePage - 1) * state.pageSize;
  const pageItems = state.catalog.slice(start, start + state.pageSize);
  const hasMoreBeyondPage = start + pageItems.length < state.catalog.length || state.catalogHasMore;

  $('#collection-meta').textContent = state.catalogLoading && !state.catalog.length
    ? 'Loading library…'
    : `${totalItems} floor plans${state.catalogTotal === null && state.catalogHasMore ? '+' : ''}${state.catalogScope ? ` · ${state.catalogScope}` : ''}`;
  setNotice(state.catalogError);
  if (pageItems.length) gallery.append(...pageItems.map((plan) => createCard(plan, 'browse')));
  else if (state.catalogError) showEmpty('Unable to load floor plans', 'Check the catalog API configuration and try again.');
  else if (state.catalogLoading) showEmpty('Loading your floor plans…', 'Fetching floor plans from the catalog.');
  else showEmpty('No floor plans yet', 'Connect the catalog API to start browsing.');

  renderPagination({
    currentPage: state.browsePage,
    totalItems,
    pageItemCount: pageItems.length,
    totalPages: knownTotalPages,
    hasNext: knownTotalPages !== null ? state.browsePage < knownTotalPages : hasMoreBeyondPage,
    onPageChange: (page) => {
      void ensureCatalogPage(page);
    },
  });
}

async function loadCatalog() {
  if (state.catalogLoading || !state.catalogHasMore) return;
  state.catalogLoading = true;
  state.catalogError = null;
  render();
  try {
    const query = state.nextPageToken ? `?pageToken=${encodeURIComponent(state.nextPageToken)}` : '';
    const page = await api(`/v1/floor-plans${query}`);
    if (typeof page.total === 'number') state.catalogTotal = page.total;
    const seen = new Set(state.catalog.map((plan) => plan.id));
    const fresh = page.items.filter((plan) => !seen.has(plan.id));
    state.catalog.push(...fresh);
    state.nextPageToken = page.nextPageToken;
    state.catalogHasMore = Boolean(page.nextPageToken) && fresh.length > 0;
  } catch (error) {
    state.catalogError = error.message;
    state.catalogHasMore = false;
  } finally {
    state.catalogLoading = false;
    render();
  }
}

async function ensureCatalogPage(targetPage) {
  const safeTarget = Math.max(1, targetPage);
  state.browsePage = safeTarget;
  render();
  while (state.catalog.length < safeTarget * state.pageSize && state.catalogHasMore && !state.catalogLoading) {
    await loadCatalog();
  }
  render();
}

async function pollSearch(id) {
  try {
    const since = state.search?.results?.length ?? 0;
    const search = await api(`/v1/floor-plans/search/${encodeURIComponent(id)}?since=${since}`);
    if (state.searchId !== id) return;
    state.search = { ...search, results: [...(state.search?.results || []), ...search.results] };
    render();
    if (search.status === 'running') state.pollTimer = setTimeout(() => pollSearch(id), 1200);
  } catch (error) {
    if (state.searchId !== id) return;
    state.search = { ...state.search, status: 'failed', error: error.message };
    render();
  }
}

async function startSearch(query) {
  if (!query) return;
  const sequence = ++state.searchSequence;
  if (state.pollTimer) clearTimeout(state.pollTimer);
  if (state.searchId) void fetch(`/v1/floor-plans/search/${encodeURIComponent(state.searchId)}`, { method: 'DELETE' }).catch(() => {});
  state.mode = 'search';
  state.searchPage = 1;
  state.searchId = null;
  state.search = { query, status: 'running', scanned: 0, failed: 0, results: [] };
  render();
  try {
    const search = await api('/v1/floor-plans/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    if (sequence !== state.searchSequence) {
      void fetch(`/v1/floor-plans/search/${encodeURIComponent(search.id)}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    state.search = search;
    state.searchId = search.id;
    render();
    await pollSearch(search.id);
  } catch (error) {
    if (sequence !== state.searchSequence) return;
    state.search = { ...state.search, status: 'failed', error: error.message };
    render();
  }
}

async function pollAudit(id) {
  try {
    const since = state.audit?.results?.length ?? 0;
    const audit = await api(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(id)}?since=${since}`);
    if (state.auditId !== id) return;
    for (const item of audit.results) state.auditMap.set(item.id, item);
    state.audit = { ...audit, results: [...(state.audit?.results || []), ...audit.results] };
    render();
    if (audit.status === 'running') state.auditPollTimer = setTimeout(() => pollAudit(id), 1200);
  } catch (error) {
    if (state.auditId !== id) return;
    state.audit = { ...state.audit, status: 'failed', error: error.message };
    render();
  }
}

async function startAudit() {
  const sequence = ++state.auditSequence;
  if (state.auditPollTimer) clearTimeout(state.auditPollTimer);
  if (state.auditId && state.audit?.status === 'running') {
    void fetch(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(state.auditId)}`, { method: 'DELETE' }).catch(() => {});
  }
  state.mode = 'audit';
  state.auditPage = 1;
  state.auditId = null;
  state.auditMap.clear();
  state.audit = { status: 'running', scanned: 0, failed: 0, totalInputTokens: 0, results: [] };
  render();
  try {
    const audit = await api('/v1/floor-plans/analyze-catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (sequence !== state.auditSequence) {
      void fetch(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(audit.id)}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    state.audit = audit;
    state.auditId = audit.id;
    for (const item of audit.results || []) state.auditMap.set(item.id, item);
    render();
    await pollAudit(audit.id);
  } catch (error) {
    if (sequence !== state.auditSequence) return;
    state.audit = { ...state.audit, status: 'failed', error: error.message };
    render();
  }
}

async function populateReportSelect(select, endpoint, defaultLabel) {
  try {
    if (!select) return;
    const previous = select.value;
    const { reports } = await api(endpoint);
    select.replaceChildren();
    const freshOption = document.createElement('option');
    freshOption.value = '';
    freshOption.textContent = defaultLabel;
    select.append(freshOption);
    for (const report of reports || []) {
      const option = document.createElement('option');
      option.value = report.fileName;
      const kb = Math.max(1, Math.round((report.sizeBytes ?? 0) / 1024));
      option.textContent = `Resume: ${report.fileName} (${kb} KB)`;
      select.append(option);
    }
    if (previous && (reports || []).some((r) => r.fileName === previous)) {
      select.value = previous;
    }
  } catch {
    // Non-fatal: user can still run a new CSV report.
  }
}

async function loadProjectReports() {
  await populateReportSelect($('#projects-resume-select'), '/v1/projects/reports', 'New CSV report');
}

async function loadReraReports() {
  await populateReportSelect($('#rera-resume-select'), '/v1/rera/reports', 'New RERA CSV report');
}

async function pollProjectsAnalysis(id) {
  try {
    const since = state.projectsJob?.results?.length ?? 0;
    const job = await api(`/v1/projects/analyze-all/${encodeURIComponent(id)}?since=${since}`);
    if (state.projectsJobId !== id) return;
    state.projectsJob = { ...job, results: [...(state.projectsJob?.results || []), ...job.results] };
    render();
    if (job.status === 'running') {
      state.projectsPollTimer = setTimeout(() => pollProjectsAnalysis(id), 1200);
    } else {
      void loadProjectReports();
    }
  } catch (error) {
    if (state.projectsJobId !== id) return;
    state.projectsJob = { ...state.projectsJob, status: 'failed', error: error.message };
    render();
  }
}

async function startProjectsAnalysis({ onlyWithPolygon = false, floorPlansOnly = false } = {}) {
  const sequence = ++state.projectsSequence;
  if (state.projectsPollTimer) clearTimeout(state.projectsPollTimer);
  if (state.projectsJobId && state.projectsJob?.status === 'running') {
    void fetch(`/v1/projects/analyze-all/${encodeURIComponent(state.projectsJobId)}`, { method: 'DELETE' }).catch(() => {});
  }
  const limitVal = $('#projects-limit').value;
  const resumeCsv = $('#projects-resume-select')?.value || '';
  const payload = {
    ...(limitVal ? { maxProjects: Number(limitVal) } : {}),
    ...(resumeCsv ? { resumeCsv } : {}),
  };

  state.mode = 'projects';
  state.projectsPage = 1;
  state.projectTypeFilter = 'all';
  state.projectFlagFilter = 'all';
  $('#project-flag-filter').value = 'all';
  state.projectsJobId = null;
  state.projectsJob = {
    status: 'running',
    onlyWithPolygon,
    floorPlansOnly,
    projectsTotal: 0,
    projectsCompleted: 0,
    projectsSkippedNoPolygon: 0,
    projectsFailed: 0,
    imagesDiscovered: 0,
    imagesScanned: 0,
    imagesSkippedCached: 0,
    imagesFailed: 0,
    skippedNonImages: 0,
    totalInputTokens: 0,
    projectSummary: {
      projectsWithGoodFloorPlans: 0,
      projectsWithFloorPlans: 0,
      projectsWithOnlyNonGoodFloorPlans: 0,
      projectsWithNoFloorPlans: 0,
      projectsSkippedNoPolygon: 0,
    },
    results: [],
  };
  render();
  const endpoint = onlyWithPolygon && floorPlansOnly
    ? '/v1/projects/analyze-polygon-floor-plans'
    : '/v1/projects/analyze-all';
  try {
    const job = await api(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (sequence !== state.projectsSequence) {
      void fetch(`/v1/projects/analyze-all/${encodeURIComponent(job.id)}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    state.projectsJob = job;
    state.projectsJobId = job.id;
    render();
    await pollProjectsAnalysis(job.id);
  } catch (error) {
    if (sequence !== state.projectsSequence) return;
    state.projectsJob = { ...state.projectsJob, status: 'failed', error: error.message };
    render();
  }
}

async function pollReraAnalysis(id) {
  try {
    const since = state.reraJob?.results?.length ?? 0;
    const job = await api(`/v1/rera/analyze/${encodeURIComponent(id)}?since=${since}`);
    if (state.reraJobId !== id) return;
    state.reraJob = { ...job, results: [...(state.reraJob?.results || []), ...job.results] };
    render();
    if (job.status === 'running') {
      state.reraPollTimer = setTimeout(() => pollReraAnalysis(id), 1200);
    } else {
      void loadReraReports();
    }
  } catch (error) {
    if (state.reraJobId !== id) return;
    state.reraJob = { ...state.reraJob, status: 'failed', error: error.message };
    render();
  }
}

async function startReraAnalysis() {
  const sequence = ++state.reraSequence;
  if (state.reraPollTimer) clearTimeout(state.reraPollTimer);
  if (state.reraJobId && state.reraJob?.status === 'running') {
    void fetch(`/v1/rera/analyze/${encodeURIComponent(state.reraJobId)}`, { method: 'DELETE' }).catch(() => {});
  }
  const limitVal = $('#rera-limit').value;
  const resumeCsv = $('#rera-resume-select')?.value || '';
  const classificationMode = $('#rera-mode')?.value || 'ai_all';
  const payload = {
    ...(limitVal ? { maxProjects: Number(limitVal) } : {}),
    ...(resumeCsv ? { resumeCsv } : {}),
    classificationMode,
  };

  state.mode = 'rera';
  state.reraPage = 1;
  state.reraCategoryFilter = 'all';
  state.reraMethodFilter = 'all';
  $('#rera-method-filter').value = 'all';
  state.reraJobId = null;
  state.reraJob = {
    status: 'running',
    classificationMode,
    useAiFallback: classificationMode !== 'rules_only',
    projectsTotal: 0,
    projectsCompleted: 0,
    projectsFailed: 0,
    filesDiscovered: 0,
    filesProcessed: 0,
    filesSkippedCached: 0,
    filesClassifiedByRule: 0,
    filesClassifiedByAi: 0,
    filesFailed: 0,
    totalInputTokens: 0,
    categorySummary: { groupCounts: {}, typeCounts: {}, projectsByGroup: {}, projectsByType: {}, projectsWithReraFiles: 0, projectsWithNoReraFiles: 0 },
    results: [],
  };
  render();
  try {
    const job = await api('/v1/rera/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (sequence !== state.reraSequence) {
      void fetch(`/v1/rera/analyze/${encodeURIComponent(job.id)}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    state.reraJob = job;
    state.reraJobId = job.id;
    render();
    await pollReraAnalysis(job.id);
  } catch (error) {
    if (sequence !== state.reraSequence) return;
    state.reraJob = { ...state.reraJob, status: 'failed', error: error.message };
    render();
  }
}


function intelDomain(row) {
  if (['geo', 'geo_hazard', 'connectivity_zoning'].includes(row.domain)) return 'geo';
  if (['floor_plan', 'vaastu', 'room_usability', 'tower_floor_plate'].includes(row.domain)) return 'floor_plan';
  if (['noc_legal', 'noc_clearance', 'land_title', 'approvals_permits', 'engineering_safety'].includes(row.domain)) return 'noc_legal';
  return 'site';
}
function parseStructuredMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}
function createIntelCard(row) {
  const card = document.createElement('article'); card.className = 'card intel-card';
  const meta = parseStructuredMeta(row.structured_json);
  if (row.proofUrl) {
    const link = document.createElement('a'); link.href = row.proofUrl; link.target = '_blank'; link.rel = 'noopener';
    const image = document.createElement('img'); image.src = row.proofUrl; image.alt = row.proof_caption || row.hud_headline; image.loading = 'lazy'; link.append(image); card.append(link);
  }
  const body = document.createElement('div'); body.className = 'intel-card-body';
  const verdict = document.createElement('span'); verdict.className = 'intel-verdict ' + String(row.verdict).toLowerCase(); verdict.textContent = row.verdict + ' \u00b7 Severity ' + row.severity;
  const badge = document.createElement('span'); badge.className = 'intel-agent'; badge.textContent = row.agent_id;
  const topicBadge = document.createElement('span'); topicBadge.className = 'intel-topic'; topicBadge.textContent = row.domain || 'general';
  body.append(verdict, badge, topicBadge);
  const fallbackCutNote = row.proofUrl && !meta.proof_source_note
    ? `Cut from ${row.entity_label || row.source_type || 'source'}${row.source_page ? `, Page ${row.source_page}` : ''}${row.crop_bbox_norm ? `, region ${row.crop_bbox_norm}` : ''}`
    : '';
  const annotationNotesText = Array.isArray(meta.proof_annotation_notes) && meta.proof_annotation_notes.length
    ? 'Notes: ' + meta.proof_annotation_notes.join(' · ')
    : '';
  const rowTokenText = row.row_total_tokens > 0
    ? `Tokens: ${Number(row.row_total_tokens).toLocaleString()} (${Number(row.row_input_tokens || 0).toLocaleString()} in, ${Number(row.row_output_tokens || 0).toLocaleString()} out${row.row_thinking_tokens ? `, ${Number(row.row_thinking_tokens).toLocaleString()} thinking` : ''})${row.call_batch_rows > 1 ? ` · 1/${row.call_batch_rows} of ${Number(row.call_total_tokens).toLocaleString()} call` : ''}${row.token_model ? ` · ${row.token_model}` : ''}`
    : (row.token_role === 'none' ? 'Tokens: 0 (no AI call)' : '');
  for (const [tag, text, cls] of [
    ['small', row.project_name, ''],
    ['small', row.fact_key, 'intel-fact-key'],
    ['h3', row.hud_headline, ''],
    ['p', row.spoken_answer, ''],
    ['p', row.buyer_verify_q ? 'Ask: ' + row.buyer_verify_q : '', ''],
    ['small', rowTokenText, 'intel-fact-key'],
    ['small', annotationNotesText, 'intel-proof-note'],
    ['small', meta.proof_source_note || fallbackCutNote, 'intel-proof-note'],
    ['small', row.proof_caption, ''],
    ['small', [row.entity_label, row.source_page ? 'Source page ' + row.source_page : ''].filter(Boolean).join(' \u00b7 '), ''],
  ]) {
    if (!text) continue; const el = document.createElement(tag); if (cls) el.className = cls; el.textContent = text; body.append(el);
  }
  card.append(body); return card;
}
function populateIntelTopics(rows) {
  const select = $('#intel-topic-filter');
  const current = select.value || 'all';
  const counts = {};
  for (const r of rows) {
    const d = r.domain || 'general';
    counts[d] = (counts[d] || 0) + 1;
  }
  const keys = Object.keys(counts).sort();
  select.innerHTML = '';
  const allOpt = document.createElement('option'); allOpt.value = 'all'; allOpt.textContent = 'All topics'; select.append(allOpt);
  for (const k of keys) {
    const opt = document.createElement('option'); opt.value = k; opt.textContent = `${k} (${counts[k]})`; select.append(opt);
  }
  select.value = counts[current] ? current : 'all';
}
function renderIntel(gallery) {
  const job = state.intelJob; const rows = job?.results || [];
  populateIntelTopics(rows);
  const selectedTopic = $('#intel-topic-filter').value;
  const filtered = rows.filter(row => ($('#intel-agent-filter').value === 'all' || row.agent_id === $('#intel-agent-filter').value) && ($('#intel-domain-filter').value === 'all' || intelDomain(row) === $('#intel-domain-filter').value) && (selectedTopic === 'all' || row.domain === selectedTopic) && ($('#intel-verdict-filter').value === 'all' || row.verdict === $('#intel-verdict-filter').value) && (!$('#intel-proofs-only').checked || Boolean(row.proofUrl)));
  const pages = Math.max(1, Math.ceil(filtered.length / state.pageSize)); state.intelPage = Math.min(state.intelPage, pages);
  const pageRows = filtered.slice((state.intelPage - 1) * state.pageSize, state.intelPage * state.pageSize);
  $('#intel-tab-count').textContent = '(' + rows.length + ')';
  $('#intel-progress-title').textContent = job?.currentStep || job?.currentProjectName || 'Fetching project intelligence';
  const usage = job?.tokenUsage;
  const rUsage = usage?.reasoning;
  const dUsage = usage?.decisions;
  const totalTok = usage?.totalTokens ?? ((job?.totalInputTokens || 0) + (job?.totalOutputTokens || 0));
  const fmtNum = (n) => Number(n || 0).toLocaleString();
  const rModels = rUsage?.byModel ? Object.keys(rUsage.byModel).join(', ') : '';
  const tokenText = usage
    ? `Reasoning${rModels ? ` (${rModels})` : ''}: ${fmtNum(rUsage.totalTokens)} (${fmtNum(rUsage.inputTokens)} in, ${fmtNum(rUsage.outputTokens)} out${rUsage.reasoningTokens ? `, ${fmtNum(rUsage.reasoningTokens)} thinking` : ''}) \u00b7 Decisions: ${fmtNum(dUsage.totalTokens)} (${dUsage.calls || 0} calls) \u00b7 Total: ${fmtNum(totalTok)}`
    : `${fmtNum(job?.totalInputTokens)} in / ${fmtNum(job?.totalOutputTokens)} out tokens`;
  const detailParts = [
    (job?.projectsCompleted || 0) + '/' + (job?.totalProjects || '?') + ' projects',
    job?.docsTotal ? job.docsCompleted + '/' + job.docsTotal + ' assets' : '',
    job?.pagesTotal ? job.pagesCompleted + '/' + job.pagesTotal + ' PDF pages' : '',
    tokenText,
  ].filter(Boolean);
  const progress = detailParts.join(' \u00b7 ');
  $('#intel-progress-detail').textContent = progress; $('#collection-meta').textContent = progress;
  $('#intel-summary-pill').textContent = rows.length + ' facts \u00b7 ' + (job?.stats?.riskCount || 0) + ' risks \u00b7 ' + (job?.stats?.proofCropsCount || 0) + ' proofs';
  const tokensPill = $('#intel-tokens-pill');
  tokensPill.hidden = !job;
  if (job) tokensPill.textContent = tokenText;
  $('#intel-csv-path').hidden = !job?.csvPath; $('#intel-csv-path').textContent = job?.csvPath ? 'Saved: reports/' + job.csvPath : '';
  setNotice(job?.error || job?.warnings?.join(' \u00b7 ') || '');
  if (pageRows.length) gallery.append(...pageRows.map(createIntelCard));
  else showEmpty(job?.status === 'running' ? 'Extracting insights...' : 'No insights match these filters', 'Cards and visual proofs appear as each project completes.');
  renderPagination({ currentPage: state.intelPage, totalItems: filtered.length, pageItemCount: pageRows.length, totalPages: pages, hasNext: state.intelPage < pages, onPageChange: page => { state.intelPage = page; render(); } });
}
let intelConfigCache = null;
function syncIntelModelPlaceholder() {
  const provider = $('#intel-provider').value;
  const providers = intelConfigCache?.providers || {};
  const defaultModel = provider && providers[provider]?.defaultModel
    ? providers[provider].defaultModel
    : (intelConfigCache?.defaultModel || 'gemini-4-carbon');
  $('#intel-model').placeholder = defaultModel;
}
async function loadIntelConfig() {
  const pill = $('#intel-config-pill');
  try {
    const cfg = await api('/v1/intel/config');
    intelConfigCache = cfg;
    const providers = cfg.providers || {};
    const providerSelect = $('#intel-provider');
    const providerLabels = {
      gemini_decisions: 'Gemini — Decisions key',
      deepseek: 'DeepSeek',
      openai: 'OpenAI',
      gemini: 'Gemini intel',
    };
    const defaultModels = {
      gemini_decisions: 'gemini-4-carbon',
      deepseek: 'deepseek-flash',
      openai: 'gpt-6.2-astra',
      gemini: 'gemini-4-carbon',
    };
    for (const key of ['gemini_decisions', 'deepseek', 'openai', 'gemini']) {
      const opt = providerSelect.querySelector(`option[value="${key}"]`);
      if (!opt) continue;
      const info = providers[key];
      opt.disabled = Boolean(info && !info.configured);
      const model = info?.defaultModel || defaultModels[key];
      const modelLabel = (key === 'gemini_decisions' || key === 'gemini') && model === 'gemini-4-carbon'
        ? 'gemini-4-carbon / hydrogen'
        : model;
      opt.textContent = `${providerLabels[key]} (${modelLabel})${info && !info.configured ? ' — no key' : ''}`;
    }
    if (providerSelect.value && providers[providerSelect.value] && !providers[providerSelect.value].configured) {
      providerSelect.value = '';
    }
    syncIntelModelPlaceholder();
    const keyList = ['gemini_decisions', 'deepseek', 'openai', 'gemini']
      .filter((k) => providers[k]?.configured)
      .map((k) => (k === 'gemini_decisions' ? 'Gemini(Decisions key)' : k === 'deepseek' ? 'DeepSeek' : k === 'openai' ? 'OpenAI' : 'Gemini(intel)'));
    const readyAny = Boolean(cfg.hasIntelApiKey || cfg.anyProviderConfigured);
    pill.textContent = [
      `Reasoning: ${cfg.hasIntelApiKey ? `${cfg.provider || 'configured'} (${cfg.defaultModel})` : (providers.gemini_decisions?.configured ? 'pick Gemini — Decisions key' : 'missing key')}`,
      keyList.length ? `Keys: ${keyList.join(', ')}` : '',
      `S3: ${cfg.s3Configured ? 'ready' : 'missing'}`,
      `DB CSV: ${cfg.dbExportAvailable ? 'ready' : 'missing'}`,
    ].filter(Boolean).join(' \u00b7 ');
    pill.classList.toggle('is-warn', !readyAny);
    const dbOpt = $('#intel-source').querySelector('option[value="db_s3"]');
    if (dbOpt) dbOpt.disabled = !(cfg.s3Configured && cfg.dbExportAvailable);
  } catch {
    pill.textContent = 'Could not load intel config';
  }
}
async function loadIntelReports() { await populateReportSelect($('#intel-resume-select'), '/v1/intel/reports', 'New intelligence CSV report'); }
async function pollIntelAnalysis(id) {
  try {
    const since = state.intelJob?.results?.length || 0;
    const job = await api('/v1/intel/analyze/' + encodeURIComponent(id) + '?since=' + since);
    if (state.intelJobId !== id) return;
    state.intelJob = { ...job, results: [...(state.intelJob?.results || []), ...job.results] }; render();
    if (job.status === 'running') state.intelPollTimer = setTimeout(() => pollIntelAnalysis(id), 1200);
    else void loadIntelReports();
  } catch (error) { if (state.intelJobId !== id) return; state.intelJob = { ...state.intelJob, status: 'failed', error: error.message }; render(); }
}
async function startIntelAnalysis() {
  const domains = [[$('#intel-domain-site'), 'site'], [$('#intel-domain-geo'), 'geo'], [$('#intel-domain-floor-plan'), 'floor_plan'], [$('#intel-domain-noc-legal'), 'noc_legal']].filter(([el]) => el.checked).map(([, domain]) => domain);
  if (!domains.length) { setNotice('Select at least one intelligence domain.'); return; }
  const mode = $('#intel-mode').value || 'plans_only';
  const source = $('#intel-source').value || 'api';
  const provider = $('#intel-provider').value || '';
  const intelModel = $('#intel-model').value.trim();
  const projectIds = $('#intel-project-ids').value.split(/[,\s]+/).filter(Boolean);
  const resumeCsv = $('#intel-resume-select').value;
  const resumeIncomplete = Boolean(resumeCsv && $('#intel-resume-incomplete').checked);
  const sequence = ++state.intelSequence; clearTimeout(state.intelPollTimer);
  state.mode = 'intel'; state.intelPage = 1; state.intelJobId = null; state.intelJob = { status: 'running', results: [] }; render();
  try {
    const payload = {
      mode,
      source,
      ...(provider ? { provider } : {}),
      ...(source === 'db_s3' ? { dbExportCsv: 'rera-db-export.csv' } : {}),
      ...(intelModel ? { intelModel } : {}),
      maxProjects: Number($('#intel-limit').value),
      domains,
      ...(projectIds.length ? { projectIds } : {}),
      ...(resumeCsv ? { resumeCsv } : {}),
      ...(resumeIncomplete ? { resumeIncomplete: true } : {}),
    };
    const job = await api('/v1/intel/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (sequence !== state.intelSequence) { void fetch('/v1/intel/analyze/' + job.id, { method: 'DELETE' }).catch(() => {}); return; }
    state.intelJob = job; state.intelJobId = job.id; render(); await pollIntelAnalysis(job.id);
  } catch (error) { if (sequence !== state.intelSequence) return; state.intelJob = { ...state.intelJob, status: 'failed', error: error.message }; render(); }
}
$('#intel-tab').addEventListener('click', () => { state.mode = 'intel'; render(); });
$('#intel-provider').addEventListener('change', syncIntelModelPlaceholder);
$('#analyze-intel-btn').addEventListener('click', startIntelAnalysis);
for (const el of [$('#intel-agent-filter'), $('#intel-domain-filter'), $('#intel-topic-filter'), $('#intel-verdict-filter'), $('#intel-proofs-only')]) el.addEventListener('change', () => { state.intelPage = 1; render(); });
for (const [el, format] of [[$('#intel-export-csv'), 'csv'], [$('#intel-export-summary-csv'), 'summary_csv'], [$('#intel-export-json'), 'json']]) el.addEventListener('click', () => { if (state.intelJobId) window.location.assign('/v1/intel/analyze/' + state.intelJobId + '?format=' + format); });
$('#cancel-intel-audit').addEventListener('click', async () => {
  if (!state.intelJobId) return;
  try { const job = await api('/v1/intel/analyze/' + state.intelJobId, { method: 'DELETE' }); state.intelJob = { ...job, results: state.intelJob.results }; render(); } catch (error) { setNotice(error.message); }
});
void loadIntelConfig();
void loadIntelReports();

$('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  startSearch($('#query').value.trim());
});
document.querySelectorAll('.prompt-chip').forEach((button) => button.addEventListener('click', () => {
  $('#query').value = button.dataset.query;
  startSearch(button.dataset.query);
}));
$('#browse-tab').addEventListener('click', () => { state.mode = 'browse'; render(); });
$('#results-tab').addEventListener('click', () => { state.mode = 'search'; render(); });
$('#audit-tab').addEventListener('click', () => { state.mode = 'audit'; render(); });
$('#projects-tab').addEventListener('click', () => { state.mode = 'projects'; render(); });
$('#rera-tab').addEventListener('click', () => { state.mode = 'rera'; render(); });
$('#start-audit-btn').addEventListener('click', startAudit);
$('#analyze-projects-btn').addEventListener('click', () => startProjectsAnalysis());
$('#analyze-polygon-floor-plans-btn').addEventListener('click', () => startProjectsAnalysis({ onlyWithPolygon: true, floorPlansOnly: true }));
$('#analyze-rera-btn').addEventListener('click', startReraAnalysis);

$('#threshold').addEventListener('input', (event) => {
  state.threshold = Number(event.target.value) / 100;
  state.searchPage = 1;
  $('#threshold-value').textContent = `${event.target.value}%`;
  render();
});
$('#search-only-floor-plans').addEventListener('change', (event) => {
  state.searchOnlyFloorPlans = event.target.checked;
  state.searchPage = 1;
  render();
});
$('#floor-plan-filter').addEventListener('change', (event) => {
  state.floorPlanFilter = event.target.value;
  state.auditPage = 1;
  render();
});
$('#quality-filter').addEventListener('change', (event) => {
  state.qualityMin = Number(event.target.value);
  state.auditPage = 1;
  render();
});
$('#hide-multi-plan').addEventListener('change', (event) => {
  state.hideMultiPlan = event.target.checked;
  state.auditPage = 1;
  render();
});
$('#fp-threshold').addEventListener('input', (event) => {
  state.fpThreshold = Number(event.target.value) / 100;
  state.auditPage = 1;
  $('#fp-threshold-value').textContent = `${event.target.value}%`;
  render();
});
$('#project-type-filter').addEventListener('change', (event) => {
  state.projectTypeFilter = event.target.value;
  state.projectsPage = 1;
  render();
});
$('#project-flag-filter').addEventListener('change', (event) => {
  state.projectFlagFilter = event.target.value;
  state.projectsPage = 1;
  render();
});
$('#rera-category-filter').addEventListener('change', (event) => {
  state.reraCategoryFilter = event.target.value;
  state.reraPage = 1;
  state.intelPage = 1;
  render();
});
$('#rera-method-filter').addEventListener('change', (event) => {
  state.reraMethodFilter = event.target.value;
  state.reraPage = 1;
  render();
});
$('#page-size').addEventListener('change', (event) => {
  state.pageSize = Number(event.target.value);
  state.browsePage = 1;
  state.searchPage = 1;
  state.auditPage = 1;
  state.projectsPage = 1;
  state.reraPage = 1;
  if (state.mode === 'browse') void ensureCatalogPage(1);
  else render();
});
$('#page-prev').addEventListener('click', () => {
  if (!activePageHandler || currentPageNumber <= 1) return;
  activePageHandler(currentPageNumber - 1);
  scrollCollectionTop();
});
$('#page-next').addEventListener('click', () => {
  if (!activePageHandler) return;
  activePageHandler(currentPageNumber + 1);
  scrollCollectionTop();
});
$('#export-csv').addEventListener('click', () => {
  if (state.auditId) window.location.assign(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(state.auditId)}?format=csv`);
});
$('#export-json').addEventListener('click', () => {
  if (state.auditId) window.location.assign(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(state.auditId)}?format=json`);
});
$('#projects-export-csv').addEventListener('click', () => {
  if (state.projectsJobId) window.location.assign(`/v1/projects/analyze-all/${encodeURIComponent(state.projectsJobId)}?format=csv`);
});
$('#projects-export-json').addEventListener('click', () => {
  if (state.projectsJobId) window.location.assign(`/v1/projects/analyze-all/${encodeURIComponent(state.projectsJobId)}?format=json`);
});
$('#rera-export-csv').addEventListener('click', () => {
  if (state.reraJobId) window.location.assign(`/v1/rera/analyze/${encodeURIComponent(state.reraJobId)}?format=csv`);
});
$('#rera-export-json').addEventListener('click', () => {
  if (state.reraJobId) window.location.assign(`/v1/rera/analyze/${encodeURIComponent(state.reraJobId)}?format=json`);
});
$('#cancel-search').addEventListener('click', async () => {
  if (!state.searchId) return;
  try {
    state.search = await api(`/v1/floor-plans/search/${encodeURIComponent(state.searchId)}`, { method: 'DELETE' });
    render();
  } catch (error) { setNotice(error.message); }
});
$('#cancel-audit').addEventListener('click', async () => {
  if (!state.auditId) return;
  try {
    state.audit = await api(`/v1/floor-plans/analyze-catalog/${encodeURIComponent(state.auditId)}`, { method: 'DELETE' });
    render();
  } catch (error) { setNotice(error.message); }
});
$('#cancel-projects-audit').addEventListener('click', async () => {
  if (!state.projectsJobId) return;
  try {
    state.projectsJob = await api(`/v1/projects/analyze-all/${encodeURIComponent(state.projectsJobId)}`, { method: 'DELETE' });
    render();
  } catch (error) { setNotice(error.message); }
});
$('#cancel-rera-audit').addEventListener('click', async () => {
  if (!state.reraJobId) return;
  try {
    state.reraJob = await api(`/v1/rera/analyze/${encodeURIComponent(state.reraJobId)}`, { method: 'DELETE' });
    render();
  } catch (error) { setNotice(error.message); }
});

try {
  const health = await api('/health');
  state.catalogScope = health.catalogScope;
  const indicator = $('#service-indicator');
  indicator.classList.add(health.configured && health.catalogConfigured ? 'ready' : 'warning');
  indicator.lastChild.textContent = health.configured && health.catalogConfigured ? 'Ready to search' : 'Setup needed';
} catch {
  $('#service-indicator').lastChild.textContent = 'Connection unavailable';
}
void ensureCatalogPage(1);
void loadProjectReports();
void loadReraReports();
