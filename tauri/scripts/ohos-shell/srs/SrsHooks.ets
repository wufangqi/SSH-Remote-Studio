// Shell-wide hooks shared by the entry ability and the wrapping page.
//
// The Rust side creates the ArkWeb component through a helper object, so the
// page cannot attach component callbacks to it afterwards. These hooks are set
// once by EntryAbility/MainPage and consumed by the forked webview builder in
// SrsWebview.ets (the @ohos-rs/ability HAR does not expose onShowFileSelector).
import { common } from '@kit.AbilityKit';

export interface SrsFileSelectorHook {
  handle(event: OnShowFileSelectorEvent): boolean;
}

export class SrsHooks {
  static context: common.UIAbilityContext | null = null;
  static fileSelector: SrsFileSelectorHook | null = null;
}
