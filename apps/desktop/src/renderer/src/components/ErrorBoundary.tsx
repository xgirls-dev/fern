import { Component, type ErrorInfo, type ReactNode } from "react";
import { ArrowsClockwiseIcon as RefreshCw } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { Button } from "./ui/controls";
import "./ErrorBoundary.css";

interface ErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  resetKey?: string | number;
}

interface ErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[Fern ErrorBoundary:${this.props.scope ?? "root"}]`, error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, copied: false });
    }
  }

  private handleReset = () => {
    this.setState({ error: null, copied: false });
  };

  private handleCopy = () => {
    const err = this.state.error;
    if (!err) return;
    const text = `Fern ${this.props.scope ?? "app"} error: ${err.message}\n${err.stack ?? ""}`.trim();
    void navigator.clipboard?.writeText(text).then(() => {
      this.setState({ copied: true });
      window.setTimeout(() => this.setState({ copied: false }), 1600);
    });
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const label = this.props.scope ? `Something went wrong in ${this.props.scope}` : "Something went wrong";
    return (
      <div className="fern-error-boundary" role="alert">
        <div className="fern-error-boundary-card">
          <div className="fern-error-boundary-head">
            <WarningCircle size={18} aria-hidden="true" />
            <h2>{label}</h2>
          </div>
          <p className="fern-error-boundary-msg">{this.state.error.message || "An unexpected rendering error occurred."}</p>
          <div className="fern-error-boundary-actions">
            <Button variant="primary" onClick={this.handleReset}>
              <RefreshCw size={14} aria-hidden="true" />
              Reload view
            </Button>
            <Button variant="secondary" onClick={this.handleCopy}>
              <Copy size={14} aria-hidden="true" />
              {this.state.copied ? "Copied details" : "Copy details"}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
