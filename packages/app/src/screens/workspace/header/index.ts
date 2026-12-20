/**
 * The workspace header. `WorkspaceHeader` is the full header and `WorkspaceCompactHeader` the
 * compact one; both read the enclosing workspace and feed a display component.
 * `WorkspaceGateHeader` stands in while the workspace cannot be shown.
 */
export { WorkspaceHeader, type WorkspaceHeaderProps } from "./workspace-header";
export {
  WorkspaceCompactHeader,
  type WorkspaceCompactHeaderProps,
} from "./workspace-compact-header";
export { WorkspaceGateHeader } from "./workspace-gate-header";
export { deriveWorkspaceHeaderFields, type WorkspaceHeaderFields } from "./header-fields";
