// Native helpers exposed to the Tauri renderer through a small JS bridge.
//
// Scope is deliberately narrow (copy-only clipboard, picker-backed save-as):
// HarmonyOS denies clipboard reads to non-system apps and the ArkWeb clipboard
// API is not reliable on every device, so the shell provides the write path.
import { common } from '@kit.AbilityKit';
import { picker } from '@kit.CoreFileKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { SrsHooks } from './SrsHooks';

export async function pickDocuments(
  context: common.UIAbilityContext,
  mode: picker.DocumentSelectMode,
  limit: number,
): Promise<string[]> {
  const options = new picker.DocumentSelectOptions();
  options.maxSelectNumber = limit;
  options.selectMode = mode;
  const documentPicker = new picker.DocumentViewPicker(context);
  return await documentPicker.select(options);
}

export async function pickSaveTarget(
  context: common.UIAbilityContext,
  fileName: string,
): Promise<string> {
  const options = new picker.DocumentSaveOptions();
  options.newFileNames = [fileName];
  const documentPicker = new picker.DocumentViewPicker(context);
  const uris = await documentPicker.save(options);
  return uris.length > 0 ? uris[0] : '';
}

export async function copyPlainText(text: string): Promise<boolean> {
  const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
  await pasteboard.getSystemPasteboard().setData(data);
  return true;
}

function baseName(path: string): string {
  let cut = -1;
  for (let index = path.length - 1; index >= 0; index--) {
    const ch = path.charAt(index);
    if (ch === '/' || ch === '\\') {
      cut = index;
      break;
    }
  }
  const name = cut >= 0 ? path.substring(cut + 1) : path;
  return name.length > 0 ? name : 'download.bin';
}

// Registered as `window.srsOhos` on the Tauri webview. The renderer can use it
// as a fallback when navigator.clipboard rejects, and to save a file from the
// app sandbox to a user-visible location.
export class SrsJsBridge {
  async copyText(text: string): Promise<boolean> {
    try {
      return await copyPlainText(text);
    } catch (error) {
      return false;
    }
  }

  async saveAs(sourcePath: string, suggestedName: string): Promise<string> {
    const context = SrsHooks.context;
    if (!context) return '';
    const name = suggestedName && suggestedName.length > 0 ? suggestedName : baseName(sourcePath);
    const uri = await pickSaveTarget(context, name);
    if (!uri) return '';
    const source = fs.openSync(sourcePath, fs.OpenMode.READ_ONLY);
    const target = fs.openSync(uri,
      fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    try {
      fs.copyFileSync(source.fd, target.fd);
    } finally {
      fs.closeSync(source);
      fs.closeSync(target);
    }
    return uri;
  }
}
