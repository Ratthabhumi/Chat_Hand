// Project profiles: the generic part of the control plane is project-agnostic.
// Every path-taking operation resolves against the selected profile's canonical
// root and that profile's deny/allow policy.

import fs from 'node:fs';
import path from 'node:path';
import { canonicalRoot, buildDenyMatcher } from './paths.mjs';

export function projectError(code, detail) {
  const error = new Error(code);
  error.code = code;
  error.detail = detail;
  return error;
}

export function loadProjects(profilesDir, { workspaceOverride } = {}) {
  if (!fs.existsSync(profilesDir)) {
    throw projectError('PROJECTS_DIR_MISSING', profilesDir);
  }
  const projects = new Map();
  for (const name of fs.readdirSync(profilesDir)) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    const file = path.join(profilesDir, name);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw projectError('PROJECT_PROFILE_INVALID', `${name}: ${error.message}`);
    }
    if (!raw.id || typeof raw.id !== 'string') {
      throw projectError('PROJECT_PROFILE_INVALID', `${name}: missing id`);
    }
    if (projects.has(raw.id)) {
      throw projectError('PROJECT_PROFILE_DUPLICATE', raw.id);
    }
    const enabled = raw.enabled === true;
    let root = null;
    if (enabled) {
      const workspace = workspaceOverride || raw.workspace;
      if (!workspace) throw projectError('PROJECT_WORKSPACE_REQUIRED', raw.id);
      root = canonicalRoot(workspace);
    }
    projects.set(raw.id, {
      ...raw,
      enabled,
      workspace: root,
      deny: buildDenyMatcher(raw.denyFileGlobs || []),
      allow: buildDenyMatcher(raw.allowFileGlobs || []),
      protectedWrite: buildDenyMatcher(raw.protectedWriteGlobs || []),
      safetyPolicy: raw.safetyPolicy || null,
      testRoots: (raw.testRoots || []).map((entry) => entry.replace(/\\/g, '/').toLowerCase()),
      allowedCommands: new Set(raw.allowedCommands || []),
      allowedAgents: new Set(raw.allowedAgents || []),
      allowedRoles: new Set(raw.allowedRoles || [])
    });
  }
  if (projects.size === 0) throw projectError('NO_PROJECT_PROFILES', profilesDir);
  return projects;
}

export function selectProject(projects, id) {
  const project = projects.get(id);
  if (!project) throw projectError('PROJECT_NOT_FOUND', id);
  if (!project.enabled) throw projectError('PROJECT_DISABLED', id);
  return project;
}

export function isDeniedRelative(project, relativePath) {
  if (!relativePath) return false;
  const normalized = relativePath.replace(/\\/g, '/');
  if (project.allow(normalized)) return false;
  return project.deny(normalized) || project.deny(`${normalized}/`);
}

export function isProtectedWriteRelative(project, relativePath) {
  if (!relativePath || !project?.protectedWrite) return false;
  const normalized = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return false;
  return project.protectedWrite(normalized) || project.protectedWrite(`${normalized}/`);
}

export function relativeTo(project, realPath) {
  return path.relative(project.workspace, realPath).replace(/\\/g, '/');
}
