// EntryAbility for the HarmonyOS shell.
//
// The generated RustAbility template loads its own MainPage; this version
// opts out (defaultPage = false) and loads our wrapper page instead so the
// Web component can expose file selection and the JS bridge. Tunnel
// keep-alive is requested as a best-effort continuous task: HarmonyOS may
// still reclaim the process, and the request is skipped when the platform
// rejects it (for example on device types without TASK_KEEPING support).
import { RustAbility } from '@ohos-rs/ability';
import { AbilityConstant, wantAgent, Want } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import window from '@ohos.window';
import { SrsHooks } from '../srs/SrsHooks';

const NOTIFICATION_ID = 4101;

export default class EntryAbility extends RustAbility {
  public moduleName: string = "srs_tauri";
  public defaultPage: boolean = false;
  public mode: 'xcomponent' | 'webview' = 'webview'
  private backgroundTaskStarted: boolean = false;

  async onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): Promise<void> {
    SrsHooks.context = this.context;
    super.onCreate(want, launchParam);
  }

  async onWindowStageCreate(windowStage: window.WindowStage): Promise<void> {
    const mainWindow = windowStage.getMainWindowSync();
    await mainWindow.setWindowLayoutFullScreen(false);
    await super.onWindowStageCreate(windowStage);
    await windowStage.loadContent('pages/MainPage');
    await this.startKeepAlive();
  }

  onDestroy(): void | Promise<void> {
    this.stopKeepAlive();
    return super.onDestroy();
  }

  private async startKeepAlive(): Promise<void> {
    if (this.backgroundTaskStarted) return;
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: this.context.abilityInfo.bundleName,
          abilityName: this.context.abilityInfo.name,
        }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent = await wantAgent.getWantAgent(info);
      await backgroundTaskManager.startBackgroundRunning(
        this.context,
        backgroundTaskManager.BackgroundMode.TASK_KEEPING,
        agent,
      );
      this.backgroundTaskStarted = true;
      await this.publishKeepAliveNotice();
    } catch (error) {
      // Not fatal: the tunnel still works while the window is foregrounded.
      this.backgroundTaskStarted = false;
    }
  }

  private async publishKeepAliveNotice(): Promise<void> {
    try {
      const request: notificationManager.NotificationRequest = {
        id: NOTIFICATION_ID,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: 'SSH Remote Studio',
            text: 'SSH tunnels are kept alive in the background',
          },
        },
      };
      await notificationManager.publish(request);
    } catch (error) {
      // The continuous-task notification is system-owned on some releases;
      // a failed publish must not stop the tunnel.
    }
  }

  private stopKeepAlive(): void {
    if (!this.backgroundTaskStarted) return;
    this.backgroundTaskStarted = false;
    backgroundTaskManager.stopBackgroundRunning(this.context).catch(() => {
      // The ability is going away; nothing useful to report.
    });
    notificationManager.cancel(NOTIFICATION_ID).catch(() => {
      // Same as above.
    });
  }
}
