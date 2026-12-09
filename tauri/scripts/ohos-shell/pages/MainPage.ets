// Wrapper page loaded by EntryAbility with windowStage.loadContent.
//
// It hosts the shell webview (SrsWebShell) so the RUST render() call receives
// a helper whose Web component supports file selection, the JS bridge and the
// picker-backed save flow. The HAR's own MainPage is left untouched.
import { SrsWebShell } from '../srs/SrsWebShell';

@Entry
@Component
struct MainPage {
  build() {
    Stack() {
      SrsWebShell()
    }
    .width('100%')
    .height('100%')
  }
}
