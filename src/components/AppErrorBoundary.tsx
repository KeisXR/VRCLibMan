import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** 変わったら表示を戻す（画面の移動で、壊れた画面から抜けられるように）。 */
  resetKey?: string;
}

interface State {
  failed: boolean;
}

/**
 * 画面の描画中の例外でメイン画面全体が白くならないようにする。原因は console.error に残し、
 * 利用者には再読み込みとホームへ戻る操作だけを静かに出す。
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("画面の表示中にエラーが起きました", error, info.componentStack);
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="empty" role="alert">
        <p>この画面を表示できませんでした。再読み込みしても直らないときは、ホームへ戻ってください。</p>
        <div className="row-actions">
          <button type="button" className="button secondary" onClick={() => window.location.reload()}>再読み込み</button>
          <a className="button secondary" href="#/">ホームへ戻る</a>
        </div>
      </div>
    );
  }
}
