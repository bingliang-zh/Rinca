// The bundle is mounted two ways: standalone at "/" (mock/mock-server.mjs) and
// inside the Hub at "/admin/workspace/". Deriving the prefix from the page path
// keeps one build valid for both, with no per-environment build flag.
const prefix = location.pathname.startsWith('/admin/workspace') ? '/admin/workspace' : '';
export const layoutUrl = name => `${prefix}/api/${name}/layout`;

// The Hub gates writes with the admin CSRF token; the standalone mock does not.
let csrfToken;
async function csrfHeader() {
  if (csrfToken === undefined) {
    try {
      const response = await fetch('/admin/api/csrf');
      csrfToken = response.ok ? (await response.json()).csrfToken ?? '' : '';
    } catch { csrfToken = ''; }
  }
  return csrfToken;
}

async function request(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}
export const getJSON = async (url, signal) => (await request(url, { signal })).json();
export const putJSON = async (url, body) => request(url, {
  method: 'PUT',
  headers: { 'content-type': 'application/json', 'x-csrf-token': await csrfHeader() },
  body: JSON.stringify(body),
});
