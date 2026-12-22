import { Component, type ErrorInfo, type ReactNode } from "react";

interface RenderErrorBoundaryProps {
  children: ReactNode;
  /** A caught error is cleared when any of these values change, so new content renders. */
  resetKeys: readonly unknown[];
  /** The error state shown in place of the children. `retry` renders the children again. */
  renderError(error: string, retry: () => void): ReactNode;
  onError(error: unknown, componentStack: string | null | undefined): void;
}

interface RenderErrorBoundaryState {
  error: string | null;
}

/**
 * Keeps a render error inside one surface. Without it the error reaches the root boundary,
 * which replaces the whole app.
 */
export class RenderErrorBoundary extends Component<
  RenderErrorBoundaryProps,
  RenderErrorBoundaryState
> {
  state: RenderErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): RenderErrorBoundaryState {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    this.props.onError(error, info.componentStack);
  }

  componentDidUpdate(previous: RenderErrorBoundaryProps): void {
    if (this.state.error !== null && resetKeysChanged(previous.resetKeys, this.props.resetKeys)) {
      this.retry();
    }
  }

  retry = (): void => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error !== null) return this.props.renderError(this.state.error, this.retry);
    return this.props.children;
  }
}

function resetKeysChanged(previous: readonly unknown[], next: readonly unknown[]): boolean {
  return previous.length !== next.length || previous.some((key, index) => key !== next[index]);
}
