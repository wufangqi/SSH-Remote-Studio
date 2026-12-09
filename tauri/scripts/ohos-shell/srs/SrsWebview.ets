// Fork of @ohos-rs/ability 0.4.0-beta.0 `DefaultWebview.ets` (MIT).
//
// The upstream HAR builds its Web component with a fixed attribute list and
// exposes no way to attach `onShowFileSelector`, which breaks <input type=file>
// uploads (and therefore SFTP upload) on HarmonyOS. This copy keeps the same
// controller contract the Rust side expects and adds:
//   * onShowFileSelector delegated to the shell page,
//   * a `window.srsOhos` JS bridge for copy-only clipboard and save-as.
import { UIContext } from '@ohos.arkui.UIContext';
import web_webview from '@ohos.web.webview';
import { NodeController, BuilderNode, FrameNode } from '@ohos.arkui.node';
import { WebHeader } from '@kit.ArkUI';
import { SrsHooks } from './SrsHooks';
import { SrsJsBridge } from './SrsBridge';

export interface WebviewStyle {
  x?: number | string;
  y?: number | string;
  backgroundColor?: string | Color;
  visible?: string;
}

export interface WebviewInitData {
  webTag?: string;
  url: string;
  style?: WebviewStyle;
  controller?: WebviewController;
  javascriptEnable?: boolean;
  devtools?: boolean;
  autoplay?: boolean;
  userAgent?: string;
  initializationScripts?: ScriptItem[];
  headers?: Record<string, string>;
  html?: string;
  onDragAndDrop?: (event: string) => void;
  onDownloadStart?: (url: string, tempPath: string | undefined) => OnDownloadStartResult;
  onDownloadEnd?: (url: string, tempPath: string | undefined, success: boolean) => void;
  onNavigationRequest?: (url: string) => boolean;
  onTitleChange?: (title: string) => void;
}

export interface OnDownloadStartResult {
  allow?: boolean;
  tempPath?: string;
}

interface WebviewNodeData extends WebviewInitData {
  controller: WebviewController;
}

export interface JsHelper {
  getCookies: (url: string) => string;
  getUrl: () => string;
  loadUrl: (url: string, header?: Record<string, string>) => void;
  loadHtml: (html: string) => void;
  zoom: (scale: number) => void;
  refresh: () => void;
  requestFocus: () => void;
  runJavaScript: (code: string, callback: (result?: string) => void) => void;
  setBackgroundColor: (color: string) => void;
  setVisible: (visible: boolean) => void;
  clearAllBrowsingData: () => void;
}

export interface AddWebviewMethod {
  webTag: string;
  controller: JsHelper;
}

function randomTag(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let tag = 'srsweb_';
  for (let index = 0; index < 12; index++) {
    tag += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return tag;
}

@Builder
function SrsWebBuilder(data: WebviewNodeData) {
  // init with empty url and reload with loadUrl or loadData with onControllerAttached
  Web({ src: "", controller: data.controller as web_webview.WebviewController })
    .width("100%")
    .height("100%")
    .position({
      x: data.style?.x || 0,
      y: data.style?.y || 0,
    })
    .backgroundColor(data?.style?.backgroundColor)
    .visibility(data?.style?.visible === "hidden" ? Visibility.Hidden : Visibility.Visible)
    .javaScriptAccess(data?.javascriptEnable)
    .mediaPlayGestureAccess(
      typeof data?.autoplay === "boolean" && data.autoplay === true ? false : true,
    )
    .javaScriptOnDocumentStart(data?.initializationScripts)
    .onShowFileSelector((event: OnShowFileSelectorEvent) => {
      const hook = SrsHooks.fileSelector;
      return hook ? hook.handle(event) : false;
    })
    .onControllerAttached(() => {
      const ctrl = data.controller;
      try {
        ctrl.registerJavaScriptProxy(
          new SrsJsBridge(),
          'srsOhos',
          ['copyText', 'saveAs'],
          ['copyText', 'saveAs'],
        );
      } catch (error) {
        // The bridge is an optional fallback; keep loading without it.
      }
      // load url or html string
      if (data?.url) {
        const header: WebHeader[] = Object.keys(
          (data?.headers || {}) as Record<string, string>,
        ).reduce((t: WebHeader[], i) => {
          t.push({ headerKey: i, headerValue: data.headers![i] } as WebHeader);
          return t;
        }, []);
        ctrl.loadUrl(data.url, header);
      } else {
        ctrl.loadData(data!.html, "text/html", "UTF-8", " ", " ");
      }
    })
    .onLoadIntercept((event) => {
      if (typeof data?.onNavigationRequest === "function") {
        const url = event.data.getRequestUrl();
        const ret = data.onNavigationRequest(url);
        return ret;
      }
      return false;
    })
    .onTitleReceive((e) => {
      if (typeof data?.onTitleChange === "function") {
        data.onTitleChange(e.title);
      }
    });
}

const srsWebViewWrap = wrapBuilder<WebviewNodeData[]>(SrsWebBuilder);

export class SrsWebviewNodeController extends NodeController {
  private rootNode: FrameNode | null = null;
  private webviewList: Map<string, BuilderNode<WebviewNodeData[]>> = new Map();
  private webviewData: Map<string, JsHelper> = new Map();
  private uiContext: UIContext | null = null;

  constructor(uiContext: UIContext) {
    super();
    this.uiContext = uiContext;
  }

  private buildData(controller: WebviewController): JsHelper {
    const getUrl = () => {
      return controller.getUrl();
    };
    const getCookiesHelper = (url: string) => {
      return web_webview.WebCookieManager.fetchCookieSync(url) as string;
    };
    const loadUrl = (url: string, header?: Record<string, string>) => {
      const headers = Object.keys((header || {}) as Record<string, string>).reduce(
        (t, i) => {
          if (!!header![i]) {
            t.push({ headerKey: i, headerValue: header![i] });
          }
          return t;
        },
        [] as Array<WebHeader>,
      );
      controller.loadUrl(url, headers);
    };
    const loadHtml = (html: string) => {
      controller.loadData(html, "text/html", "UTF-8", " ", " ");
    };
    const data: JsHelper = {
      getUrl,
      getCookies: getCookiesHelper,
      loadUrl,
      loadHtml,
      zoom: (scale: number) => controller.zoom(scale),
      refresh: () => controller.refresh(),
      requestFocus: () => controller.requestFocus(),
      clearAllBrowsingData: () => {
        web_webview.WebStorage.deleteAllData(true);
        web_webview.WebDataBase.deleteHttpAuthCredentials();
        controller.removeCache(true);
        controller.clearHistory();
      },
      runJavaScript: (code: string, cb: (result?: string) => void) => {
        controller.runJavaScript(code).then((ret) => {
          cb(ret);
        });
      },
    } as JsHelper;
    return data;
  }

  makeNode(uiContext: UIContext): FrameNode {
    if (this.rootNode === null) {
      this.rootNode = new FrameNode(uiContext);
    }
    return this.rootNode;
  }

  addWebview(data: WebviewInitData): AddWebviewMethod {
    if (!data.webTag) {
      data.webTag = randomTag();
    }
    if (!data.controller) {
      data.controller = new web_webview.WebviewController(data.webTag) as WebviewController;
    }
    if (this.rootNode === null) {
      this.rootNode = new FrameNode(this.uiContext!);
    }

    data?.devtools && web_webview.WebviewController.setWebDebuggingAccess(true);

    const node: BuilderNode<WebviewNodeData[]> = new BuilderNode(this.uiContext!);
    node.build(srsWebViewWrap, data);
    this.webviewList.set(data.webTag, node);

    const controller = this.buildData(data.controller);
    if (typeof data?.onDownloadStart === "function" || typeof data?.onDownloadEnd === "function") {
      const download = new web_webview.WebDownloadDelegate();
      if (typeof data?.onDownloadStart === "function") {
        download.onBeforeDownload((e) => {
          const url = e.getUrl();
          const tempPath = e.getFullPath();
          const ret = data.onDownloadStart!(url, tempPath);
          if (ret.allow) {
            e.start(ret.tempPath || tempPath);
          } else {
            e.cancel();
          }
        });
      }
      if (typeof data?.onDownloadEnd === "function") {
        download.onDownloadFinish((e) => {
          const url = e.getUrl();
          const tempPath = e.getFullPath();
          data.onDownloadEnd!(url, tempPath, true);
        });
        download.onDownloadFailed((e) => {
          data.onDownloadEnd!(e.getUrl(), undefined, false);
        });
      }
      data.controller.setDownloadDelegate(download);
    }
    this.webviewData.set(data.webTag, controller);

    this.rootNode?.appendChild(node.getFrameNode());
    return {
      webTag: data.webTag,
      controller,
    };
  }

  getWebviewNode(webTag: string) {
    return this.webviewList.get(webTag);
  }
}

// extend WebviewController method
declare class WebviewController extends web_webview.WebviewController {
  getCookies: (url: string) => string;
  setBackgroundColor: (color: string) => void;
  setVisible: (visible: boolean) => void;
  clearAllBrowsingData: () => void;
}
