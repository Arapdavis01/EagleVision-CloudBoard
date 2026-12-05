// ============================================================
// ROLES AND WHAT EACH ROLE MAY DO
// ============================================================
// One table decides everything. To change what a role can do, edit it here.
//
//   '*'      = every request type (GET, POST, PUT, PATCH, DELETE)
//   [...]    = only these request types
//   []       = nothing at all (the page is hidden and the server refuses)
//
// owner  : you. Everything, including adding and removing people.
// admin  : everything except managing people.
// staff  : day-to-day work. No finance, nothing deleted from projects or client requests.
// viewer : read-only.
// ============================================================
const ROLES = ['owner', 'admin', 'staff', 'viewer'];
const ALL = '*';

const MATRIX = {
  dashboard:    { owner: ALL, admin: ALL, staff: ['GET', 'PUT'],                          viewer: ['GET', 'PUT'] }, // PUT = own preferences
  projects:     { owner: ALL, admin: ALL, staff: ['GET', 'POST', 'PUT', 'PATCH'],         viewer: ['GET'] },
  requests:     { owner: ALL, admin: ALL, staff: ['GET', 'POST', 'PUT', 'PATCH'],         viewer: ['GET'] },
  servicePlans: { owner: ALL, admin: ALL, staff: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], viewer: ['GET'] },
  alerts:       { owner: ALL, admin: ALL, staff: ['GET', 'POST'],                         viewer: ['GET'] },
  uptime:       { owner: ALL, admin: ALL, staff: ['GET'],                                 viewer: ['GET'] },
  monitoring:   { owner: ALL, admin: ALL, staff: ['GET', 'POST'],                         viewer: ['GET'] },
  upload:       { owner: ALL, admin: ALL, staff: ['POST'],                                viewer: [] },
  finance:      { owner: ALL, admin: ALL, staff: [],                                      viewer: [] },
  users:        { owner: ALL, admin: [],  staff: [],                                      viewer: [] },
};

const normaliseMethod = (m) => {
  const method = String(m || 'GET').toUpperCase();
  return method === 'HEAD' || method === 'OPTIONS' ? 'GET' : method;
};

function can(role, area, method) {
  const rule = MATRIX[area] && MATRIX[area][role];
  if (!rule) return false;
  if (rule === ALL) return true;
  return rule.includes(normaliseMethod(method));
}

// What the screens need to know to hide pages and buttons.
function permissionsFor(role) {
  const out = {};
  for (const area of Object.keys(MATRIX)) {
    out[area] = {
      view:   can(role, area, 'GET'),
      create: can(role, area, 'POST'),
      edit:   can(role, area, 'PUT'),
      delete: can(role, area, 'DELETE'),
    };
  }
  return out;
}

module.exports = { ROLES, MATRIX, can, permissionsFor };
