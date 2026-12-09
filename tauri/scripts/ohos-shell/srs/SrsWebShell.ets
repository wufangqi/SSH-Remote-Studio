// Fork of @ohos-rs/ability 0.4.0-beta.0 `DefaultXComponent.ets` (MIT).
//
// Differences from upstream:
//   * uses SrsWebviewNodeController so file uploads get onShowFileSelector,
//   * publishes the file-selector hook and ability context for the picker,
//   * exposes `window.srsOhos` (see SrsWebview/SrsBridge).
import { NodeContent } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { picker } from '@kit.CoreFileKit';
import process from '@ohos.process';
import { SrsHooks, SrsFileSelectorHook } from './SrsHooks';
import { pickDocuments, pickSaveTarget } from './SrsBridge';
import {
  AddWebviewMethod,
  OnDownloadStartResult,
  SrsWebviewNodeController,
  WebviewInitData,
  WebviewStyle,
} from './SrsWebview';

interface NativeWebViewInitData {
  id?: string;
  url?: string;
  html?: string;
  headers?: Record<string, string>;
  style?: WebviewStyle;
  javascriptEnable?: boolean;
  userAgent?: string;
  devtools?: boolean;
  autoplay?: boolean;
  transparent?: boolean;
  initializationScripts?: string[];
  onDragAndDrop?: (event: string) => void;
  onDownloadStart?: (url: string, tempPath: string | undefined) => OnDownloadStartResult;
  onDownloadEnd?: (url: string, tempPath: string | undefined, success: boolean) => void;
  onNavigationRequest?: (url: string) => boolean;
  onTitleChange?: (title: string) => void;
}

interface ArkHelperLike {
  exit: (code: number) => void;
  createWebview: (data: NativeWebViewInitData) => Object;
}

class SrsFileSelector implements SrsFileSelectorHook {
  handle(event: OnShowFileSelectorEvent): boolean {
    const context = SrsHooks.context;
    if (!context) return false;
    const mode = event.fileSelector.getMode();
    if (mode === FileSelectorMode.FileSaveMode) {
      let suggested = 'download';
      try {
        const name = event.fileSelector.getSuggestedName();
        if (name && name.length > 0) suggested = name;
      } catch (error) {
        // Older devices lack getSuggestedName; the default keeps the flow alive.
      }
      pickSaveTarget(context, suggested)
        .then((uri: string) => event.result.handleFileList(uri ? [uri] : []))
        .catch(() => event.result.handleFileList([]));
      return true;
    }
    const selectMode = mode === FileSelectorMode.FileOpenFolderMode
      ? picker.DocumentSelectMode.FOLDER
      : picker.DocumentSelectMode.FILE;
    const limit = mode === FileSelectorMode.FileOpenMultipleMode ? 50 : 1;
    pickDocuments(context, selectMode, limit)
      .then((uris: string[]) => event.result.handleFileList(uris))
      .catch(() => event.result.handleFileList([]));
    return true;
  }
}

@Component
export struct SrsWebShell {
  private rootSlot = new NodeContent();
  private webviewController = new SrsWebviewNodeController(this.getUIContext());
  private nativeModule: ESObject;
  private helper: ArkHelperLike = {
    exit: (code: number) => {
      const manager = new process.ProcessManager();
      manager.exit(code);
    },
    createWebview: (data: NativeWebViewInitData): Object => {
      const initScripts: ScriptItem[] = (data?.initializationScripts || []).map((i) => {
        return {
          script: i,
          scriptRules: ["*"],
        } as ScriptItem;
      });
      const init: WebviewInitData = {
        webTag: data?.id,
        url: data?.url || '',
        html: data?.html,
        headers: data?.headers,
        style: (data.style || {}) as WebviewStyle,
        javascriptEnable: data?.javascriptEnable ?? true,
        userAgent: data?.userAgent,
        devtools: data?.devtools,
        autoplay: data?.autoplay,
        initializationScripts: initScripts,
        onDragAndDrop: data?.onDragAndDrop,
        onDownloadStart: data?.onDownloadStart,
        onDownloadEnd: data?.onDownloadEnd,
        onNavigationRequest: data?.onNavigationRequest,
        onTitleChange: data?.onTitleChange,
      };
      if (data?.transparent && !init.style?.backgroundColor) {
        init.style!.backgroundColor = Color.Transparent;
      }
      const ret: AddWebviewMethod = this.webviewController.addWebview(init);
      const controller = ret.controller;
      controller.setBackgroundColor = (color: string) => {
        init.style!.backgroundColor = color;
        const node = this.webviewController.getWebviewNode(ret.webTag);
        node?.update(init);
      };
      controller.setVisible = (visible: boolean) => {
        init.style!.visible = visible ? "visible" : "hidden";
        const node = this.webviewController.getWebviewNode(ret.webTag);
        node?.update(init);
      };
      return ret.controller;
    },
  };
  @StorageProp("moduleName") name: string = "";
  @StorageProp("loadMode") loadMode: "async" | "sync" = "async";

  aboutToAppear(): void {
    SrsHooks.context = getContext(this) as common.UIAbilityContext;
    SrsHooks.fileSelector = new SrsFileSelector();
    this.loadNative();
  }

  private async loadNative(): Promise<void> {
    const moduleName = `lib${this.name}.so`;
    this.nativeModule = await loadSrsModule(moduleName, this.loadMode);
    this.nativeModule.render(this.helper, this.rootSlot);
  }

  build() {
    Stack() {
      ContentSlot(this.rootSlot)
      Row() {
        Column() {
          NodeContainer(this.webviewController)
            .height("100%")
            .width("100%")
        }.width("100%")
      }.height("100%")
    }
  }
}

// Same loader the HAR uses: a dynamic import keeps the UI thread from blocking
// on the first library load.
async function loadSrsModule(name: string, mode: "async" | "sync"): Promise<ESObject> {
  let loaded: ESObject;
  if (mode === "sync") {
    loaded = loadNativeModule(name);
  } else {
    loaded = await import(name);
  }
  if (typeof loaded?.default?.render === "function" && typeof loaded?.default?.init === "function") {
    return loaded.default as ESObject;
  }
  return loaded as ESObject;
}
