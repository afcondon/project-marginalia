// FFI for API.Agent
// JSON response builders for agent-optimized endpoints.
// All business logic (status lifecycle, validation) lives in PureScript.
// These functions only marshal Foreign (DuckDB rows) -> JSON strings.

// Canonical attachment store. See Projects.js for the longer comment —
// this duplication exists because PureScript FFI modules each get their
// own foreign.js in output/, and cross-module JS imports don't survive
// that copy step. Ten lines is cheaper than a bundler layer.
const _defaultStore = '/Volumes/Crucial4TB/Documents/Notes Attachments/';
const _rawStore = process.env.MARGINALIA_ATTACHMENT_STORE || _defaultStore;
const ATTACHMENT_STORE =
  _rawStore.endsWith('/') ? _rawStore : _rawStore + '/';

const filePathToAttachmentUrl = (filePath) => {
  if (!filePath) return null;
  return filePath.startsWith(ATTACHMENT_STORE)
    ? '/attachments/' + filePath.slice(ATTACHMENT_STORE.length)
    : null;
};

// Build compact project list for agent consumption.
// statusOptionsMap: plain JS object keyed by status string -> array of strings.
// Passed from PureScript via allStatusOptions.
export const buildAgentProjectListJson = (rows) => (statusOptionsMap) => {
  const projects = (rows || []).map(row => {
    const status = row.status;
    const statusOptions = statusOptionsMap[status] || [];
    const desc = row.description || null;
    return {
      id: Number(row.id),
      name: row.name,
      domain: row.domain,
      subdomain: row.subdomain || null,
      status,
      description: desc && desc.length > 200 ? desc.slice(0, 200) + "..." : desc,
      repo: row.repo || null,
      statusOptions
    };
  });
  return JSON.stringify(projects);
};

// Build full agent project detail.
// All sub-arrays are raw Rows from DuckDB; this function extracts fields.
export const buildAgentProjectDetailJson = (project) => (tagRows) => (noteRows) => (depRows) => (histRows) => (statusOptions) => {
  const projectId = Number(project.id);

  const tags = (tagRows || []).map(r => r.name).filter(Boolean);

  const recentNotes = (noteRows || []).map(n => ({
    content: n.content,
    author: n.author,
    date: n.date || n.created_at
  }));

  const blocks = [];
  const blockedBy = [];
  for (const d of (depRows || [])) {
    if (Number(d.blocker_id) === projectId) {
      blocks.push({ id: Number(d.blocked_id), name: d.blocked_name });
    } else {
      blockedBy.push({ id: Number(d.blocker_id), name: d.blocker_name });
    }
  }

  const statusHistory = (histRows || []).map(h => ({
    from: h.old_status,
    to: h.new_status,
    date: h.date || h.changed_at,
    reason: h.reason || ""
  }));

  return JSON.stringify({
    id: projectId,
    name: project.name,
    domain: project.domain,
    subdomain: project.subdomain || null,
    status: project.status,
    description: project.description || null,
    repo: project.repo || null,
    sourceUrl: project.source_url || null,
    sourcePath: project.source_path || null,
    tags,
    noteCount: Number(project.note_count) || 0,
    recentNotes,
    dependencies: { blocks, blockedBy },
    statusOptions,
    statusHistory
  });
};

// Build compact project summary returned after a status change.
// No notes, deps, or history — just the updated core fields.
export const buildAgentProjectSummaryJson = (project) => (statusOptions) => {
  return JSON.stringify({
    id: Number(project.id),
    name: project.name,
    domain: project.domain,
    subdomain: project.subdomain || null,
    status: project.status,
    description: project.description || null,
    repo: project.repo || null,
    statusOptions
  });
};

// Build note creation response from the newly inserted note row.
export const buildAgentNoteJson = (row) => {
  return JSON.stringify({
    id: Number(row.id),
    projectId: Number(row.project_id),
    content: row.content,
    author: row.author,
    createdAt: row.created_at
  });
};

// Build attachment creation response from the newly inserted row.
// URL derivation lives in Config.js and honours MARGINALIA_ATTACHMENT_STORE.
export const buildAgentAttachmentJson = (row) => {
  const filePath = row.file_path || '';
  return JSON.stringify({
    id: Number(row.id),
    projectId: Number(row.project_id),
    filename: row.filename,
    mimeType: row.mime_type,
    filePath: filePath || null,
    url: filePathToAttachmentUrl(filePath),
    description: row.description || null,
    createdAt: row.created_at
  });
};

// Build search results.
// nameRows: projects matching on name; descRows: matching on description.
// Results are deduplicated: name matches take priority.
export const buildAgentSearchJson = (query) => (nameRows) => (descRows) => {
  const seen = new Set();
  const results = [];
  for (const row of (nameRows || [])) {
    const id = Number(row.id);
    if (!seen.has(id)) {
      seen.add(id);
      results.push({ id, name: row.name, domain: row.domain, status: row.status, match: "name" });
    }
  }
  for (const row of (descRows || [])) {
    const id = Number(row.id);
    if (!seen.has(id)) {
      seen.add(id);
      results.push({ id, name: row.name, domain: row.domain, status: row.status, match: "description" });
    }
  }
  return JSON.stringify({ query, results, count: results.length });
};

// Extract status string from a project row (used by PureScript via FFI).
export const extractRowStatus = (row) => row.status || "";

// Store an uploaded file buffer in the attachment store.
// Resolves to { filename, filePath, mimeType }; rejects, naming why, if the
// store refuses.
//
// With MARGINALIA_ATTACHMENTS_PROXY set (the Mini), the bytes are PUT to
// infovore-files, which creates the file (never replacing one) on the volume.
// This process must not write under /Volumes itself: it runs under Bosun with
// no grant, and macOS answers such a write with an unreadable privacy prompt
// (docs worklog 2026-11-16). Without the proxy (a dev machine with a local
// store) it writes directly, as before.
import * as fs from 'node:fs';
import * as path from 'node:path';

const ATTACHMENTS_PROXY =
  (process.env.MARGINALIA_ATTACHMENTS_PROXY || '').replace(/\/+$/, '');

const mimeToExt = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'application/pdf': '.pdf',
};

export const saveUploadedFileImpl = (buffer) => (mimeType) => () => {
  const ext = mimeToExt[mimeType] || '.bin';
  const filename = `capture-${Date.now()}${ext}`;
  const filePath = path.join(ATTACHMENT_STORE, filename);
  const saved = { filename, filePath, mimeType };

  if (ATTACHMENTS_PROXY) {
    return fetch(`${ATTACHMENTS_PROXY}/${encodeURIComponent(filename)}`, {
      method: 'PUT',
      body: buffer,
      headers: { 'content-type': mimeType },
    }).then(async (res) => {
      if (res.status !== 201) {
        const why = (await res.text()).trim();
        throw new Error(`attachment store answered ${res.status}: ${why}`);
      }
      return saved;
    });
  }

  try {
    fs.mkdirSync(ATTACHMENT_STORE, { recursive: true });
    fs.writeFileSync(filePath, buffer);
    return Promise.resolve(saved);
  } catch (e) {
    return Promise.reject(e);
  }
};
