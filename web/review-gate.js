const key = 'xuongtem-ai-review-session';

export function reviewToken() {
  try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
}

export function setReviewToken(token) {
  try {
    if (token) sessionStorage.setItem(key, token);
    else sessionStorage.removeItem(key);
  } catch {
    // The current review still works if the browser blocks session storage.
  }
}

export function reviewDecision(rows, report) {
  const mismatches = rows?.filter(row => !row.matched) ?? [];
  if (mismatches.length || report?.verdict === 'fail') return 'needs-review';
  if (Array.isArray(rows) && report?.verdict === 'pass' && !report.regions.length) return 'passed';
  return 'draft';
}

export function reviewDownloadLabel(decision) {
  return decision === 'passed' ? 'Tải SVG đã kiểm tra'
    : decision === 'needs-review' ? 'Tải SVG cần sửa' : 'Tải SVG bản nháp';
}
