import { h, Component, Fragment } from 'preact';

import * as style from './style.css';
import 'add-css:./style.css';
import * as optStyle from '../Compress/Options/style.css';
import 'add-css:../Compress/Options/style.css';
import {
  EncoderState,
  EncoderType,
  EncoderOptions,
  ProcessorState,
  encoderMap,
  defaultProcessorState,
} from '../feature-meta';
import WorkerBridge from '../worker-bridge';
import { decodeImage, processSvg, compressImage } from '../util/pipeline';
import type { SourceImage } from '../Compress';
import { resize } from 'features/processors/resize/client';
import { Options as QuantOptionsComponent } from 'features/processors/quantize/client';
import { drawableToImageData } from '../util/canvas';
import { assertSignal, sniffMimeType } from '../util';
import prettyBytes from '../Compress/Results/pretty-bytes';
import Expander from '../Compress/Options/Expander';
import Toggle from '../Compress/Options/Toggle';
import Select from '../Compress/Options/Select';
import { createZip } from './zip';
import type SnackBarElement from 'shared/custom-els/snack-bar';
import 'shared/custom-els/loading-spinner';

type Format = 'auto' | EncoderType;

export interface BatchSettings {
  format: Format;
  /** Options remembered per encoder, so switching formats doesn't lose tweaks. */
  encoderOptions: { [K in EncoderType]?: EncoderOptions };
  resize: { enabled: boolean; maxWidth: number; maxHeight: number };
  quantize: ProcessorState['quantize'];
  keepSmallerOriginal: boolean;
  suffix: string;
}

type Status = 'queued' | 'working' | 'done' | 'kept' | 'error';

interface Item {
  id: number;
  file: File;
  thumbUrl: string;
  status: Status;
  output?: File;
  outputUrl?: string;
  error?: string;
  inWidth?: number;
  inHeight?: number;
  outWidth?: number;
  /** When the original was kept: what the compressed file would have been. */
  rejected?: { size: number; label: string };
  outHeight?: number;
}

interface Props {
  initialFiles: File[];
  /** False while the editor is open on top of the batch. */
  active: boolean;
  showSnack: SnackBarElement['showSnackbar'];
  onBack: () => void;
  onOpenInEditor: (file: File, encoderState: EncoderState) => void;
}

interface State {
  items: Item[];
  /** What the settings panel shows (may have unapplied changes). */
  settings: BatchSettings;
  /** What the current results were (or are being) made with. */
  appliedSettings: BatchSettings;
  supported?: Partial<typeof encoderMap>;
  zipping: boolean;
  dragOverList: boolean;
}

const SETTINGS_KEY = 'batchSettings';

const defaultSettings: BatchSettings = {
  format: 'webP',
  encoderOptions: {},
  resize: { enabled: false, maxWidth: 2048, maxHeight: 2048 },
  quantize: { ...defaultProcessorState.quantize, enabled: false },
  keepSmallerOriginal: true,
  suffix: '',
};

function loadSettings(): BatchSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (saved) {
      return {
        ...defaultSettings,
        ...saved,
        resize: { ...defaultSettings.resize, ...saved.resize },
        quantize: { ...defaultSettings.quantize, ...saved.quantize },
      };
    }
  } catch (err) {}
  return defaultSettings;
}

/** Which encoder "Match original" uses for each input type. */
const autoEncoderFor: { [mime: string]: EncoderType } = {
  'image/jpeg': 'mozJPEG',
  'image/png': 'oxiPNG',
  'image/webp': 'webP',
  'image/avif': 'avif',
  'image/jxl': 'jxl',
  'image/qoi': 'qoi',
  // iPhone photos: JPEG is what everything else can open.
  'image/heic': 'mozJPEG',
};

/** Formats worth listing first: the ones people actually ship in 2027. */
const featuredFormats: EncoderType[] = [
  'avif',
  'webP',
  'mozJPEG',
  'oxiPNG',
  'jxl',
];

const poolSize = Math.max(
  1,
  Math.min(4, Math.floor((navigator.hardwareConcurrency || 4) / 2)),
);

let nextId = 1;

function percentChange(before: number, after: number): number {
  return Math.round((after / before) * 100) - 100;
}

function formatBytes(bytes: number): string {
  const { value, unit } = prettyBytes(bytes);
  return `${value} ${unit}`;
}

function withSuffix(name: string, suffix: string): string {
  if (!suffix) return name;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return name + suffix;
  return name.slice(0, dot) + suffix + name.slice(dot);
}

/** Make output names unique: photo.webp, photo (2).webp, ... */
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const key = name.toLowerCase();
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf('.');
    return dot > 0
      ? `${name.slice(0, dot)} (${count})${name.slice(dot)}`
      : `${name} (${count})`;
  });
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  // Some types (jxl, qoi, wp2) often arrive without a mime type.
  return /\.(jxl|qoi|wp2|avif|webp|heic|heif)$/i.test(file.name);
}

export default class Batch extends Component<Props, State> {
  state: State = {
    items: [],
    settings: defaultSettings,
    appliedSettings: defaultSettings,
    supported: undefined,
    zipping: false,
    dragOverList: false,
  };

  private bridges = Array.from({ length: poolSize }, () => new WorkerBridge());
  private abortController = new AbortController();
  private runTimeout?: number;
  /** Number of pool workers currently pulling from the queue. */
  private activeWorkers = 0;
  private fileInput?: HTMLInputElement;

  constructor(props: Props) {
    super(props);
    // Read saved settings per batch, not once per page load.
    const saved = loadSettings();
    this.state.settings = saved;
    this.state.appliedSettings = saved;
    this.state.items = this.makeItems(props.initialFiles);

    (async () => {
      const supported: Partial<typeof encoderMap> = { ...encoderMap };
      await Promise.all(
        Object.entries(encoderMap).map(async ([name, details]) => {
          if ('featureTest' in details && !(await details.featureTest())) {
            delete supported[name as EncoderType];
          }
        }),
      );
      this.setState({ supported });
    })();
  }

  componentDidMount() {
    this.scheduleRun(0);
    window.addEventListener('paste', this.onPaste);
    window.addEventListener('keydown', this.onKeyDown);
  }

  componentWillUnmount() {
    this.abortController.abort();
    clearTimeout(this.runTimeout);
    window.removeEventListener('paste', this.onPaste);
    window.removeEventListener('keydown', this.onKeyDown);
    for (const item of this.state.items) this.revokeItem(item);
  }

  /** Called by the app when more files are dropped while batch is open. */
  addFiles(files: File[]) {
    const items = this.makeItems(files);
    if (items.length === 0) return;
    this.setState({ items: [...this.state.items, ...items] }, () =>
      this.scheduleRun(0),
    );
  }

  /** Called from the editor's "Apply to batch" button. */
  applyEncoderState(
    encoderState: EncoderState | undefined,
    quantize?: ProcessorState['quantize'],
  ) {
    if (!encoderState) return;
    const settings: BatchSettings = {
      ...this.state.settings,
      format: encoderState.type,
      encoderOptions: {
        ...this.state.settings.encoderOptions,
        [encoderState.type]: encoderState.options,
      },
      quantize: quantize || this.state.settings.quantize,
    };
    this.setState({ settings }, this.onApply);
    this.props.showSnack('Editor settings applied to all images', {
      timeout: 3000,
    });
  }

  private makeItems(files: File[]): Item[] {
    return files.filter(isImageFile).map((file) => ({
      id: nextId++,
      file,
      thumbUrl: URL.createObjectURL(file),
      status: 'queued' as Status,
    }));
  }

  private revokeItem(item: Item) {
    URL.revokeObjectURL(item.thumbUrl);
    if (item.outputUrl) URL.revokeObjectURL(item.outputUrl);
  }

  private onPaste = (e: Event) => {
    const event = e as ClipboardEvent;
    if (!this.props.active) return;
    const files = Array.from(event.clipboardData?.files || []);
    if (files.length) {
      event.preventDefault();
      this.addFiles(
        files.map((f) =>
          f.name && f.name !== 'image.png'
            ? f
            : new File([f], `pasted-${Date.now()}.png`, { type: f.type }),
        ),
      );
    }
  };

  private onKeyDown = (e: Event) => {
    const event = e as KeyboardEvent;
    if (!this.props.active) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      this.fileInput?.click();
    }
    if (mod && event.key === 'Enter' && this.isDirty()) {
      event.preventDefault();
      this.onApply();
    }
    if (mod && event.key.toLowerCase() === 's') {
      event.preventDefault();
      this.onDownloadZip();
    }
  };

  private encoderStateFor(
    mime: string,
    settings: BatchSettings = this.state.appliedSettings,
  ): EncoderState {
    const { supported } = this.state;
    let type: EncoderType =
      settings.format === 'auto'
        ? autoEncoderFor[mime] || 'webP'
        : settings.format;
    if (supported && !supported[type]) type = 'webP';
    const options =
      settings.encoderOptions[type] || encoderMap[type].meta.defaultOptions;
    return { type, options } as EncoderState;
  }

  /** Settings edits only change the panel; nothing runs until Apply. */
  private updateSettings(settings: BatchSettings) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    this.setState({ settings });
  }

  private isDirty(): boolean {
    return (
      JSON.stringify(this.state.settings) !==
      JSON.stringify(this.state.appliedSettings)
    );
  }

  /** Re-compress every image with the settings in the panel. */
  private onApply = () => {
    const settings = this.state.settings;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    // Stop the current run; its results are about to be replaced.
    this.resetRun();
    this.setState(
      {
        appliedSettings: settings,
        items: this.state.items.map((item) => ({
          ...item,
          status: 'queued',
          error: undefined,
        })),
      },
      () => this.scheduleRun(0),
    );
  };

  private onDiscard = () => {
    const settings = this.state.appliedSettings;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    this.setState({ settings });
  };

  private scheduleRun(delay: number) {
    clearTimeout(this.runTimeout);
    this.runTimeout = setTimeout(() => this.run(), delay);
  }

  private updateItem(id: number, change: Partial<Item>) {
    this.setState((state) => ({
      items: state.items.map((item) => {
        if (item.id !== id) return item;
        if (change.outputUrl && item.outputUrl) {
          URL.revokeObjectURL(item.outputUrl);
        }
        return { ...item, ...change };
      }),
    }));
  }

  private claimed = new Set<number>();

  private resetRun() {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.claimed = new Set();
    this.activeWorkers = 0;
  }

  /**
   * Start pool workers for any queued items. Workers that are already running
   * keep going and pick up newly queued items, so adding files never cancels
   * work in progress.
   */
  private run() {
    if (this.abortController.signal.aborted) this.resetRun();
    const signal = this.abortController.signal;
    const claimed = this.claimed;

    const next = (): Item | undefined =>
      this.state.items.find(
        (item) => item.status === 'queued' && !claimed.has(item.id),
      );

    const idle = this.bridges.slice(this.activeWorkers);
    for (const bridge of idle) {
      this.activeWorkers++;
      (async () => {
        try {
          await this.workLoop(signal, bridge, next, claimed);
        } finally {
          if (!signal.aborted) this.activeWorkers--;
        }
      })();
    }
  }

  private async workLoop(
    signal: AbortSignal,
    bridge: WorkerBridge,
    next: () => Item | undefined,
    claimed: Set<number>,
  ) {
    while (!signal.aborted) {
      const item = next();
      if (!item) return;
      claimed.add(item.id);
      this.updateItem(item.id, { status: 'working' });
      try {
        const result = await this.processItem(signal, item, bridge);
        if (signal.aborted) return;
        this.updateItem(item.id, result);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (signal.aborted) return;
        console.error(err);
        this.updateItem(item.id, {
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async processItem(
    signal: AbortSignal,
    item: Item,
    bridge: WorkerBridge,
  ): Promise<Partial<Item>> {
    const settings = this.state.appliedSettings;
    const file = item.file;
    const mime = (await sniffMimeType(file)) || file.type;
    assertSignal(signal);

    let decoded: ImageData;
    let vectorImage: HTMLImageElement | undefined;
    if (file.type.startsWith('image/svg+xml')) {
      vectorImage = await processSvg(signal, file);
      decoded = drawableToImageData(vectorImage);
    } else {
      decoded = await decodeImage(signal, file, bridge);
    }

    const source: SourceImage = {
      file,
      decoded,
      preprocessed: decoded,
      vectorImage,
    };
    let data = decoded;

    if (settings.resize.enabled) {
      const maxW = settings.resize.maxWidth || Infinity;
      const maxH = settings.resize.maxHeight || Infinity;
      const scale = Math.min(1, maxW / decoded.width, maxH / decoded.height);
      if (scale < 1) {
        data = await resize(
          signal,
          source,
          {
            ...defaultProcessorState.resize,
            enabled: true,
            width: Math.max(1, Math.round(decoded.width * scale)),
            height: Math.max(1, Math.round(decoded.height * scale)),
            method: vectorImage ? 'vector' : 'lanczos3',
            fitMethod: 'stretch',
          } as any,
          bridge,
        );
      }
    }

    if (settings.quantize.enabled) {
      data = await bridge.quantize(signal, data, settings.quantize);
    }

    const encoderState = this.encoderStateFor(mime, settings);
    let output = await compressImage(
      signal,
      data,
      encoderState,
      file.name,
      bridge,
    );
    output = new File([output], withSuffix(output.name, settings.suffix), {
      type: output.type,
    });

    const base: Partial<Item> = {
      inWidth: decoded.width,
      inHeight: decoded.height,
      outWidth: data.width,
      outHeight: data.height,
      error: undefined,
    };

    // Bigger than what we started with? That's never what anyone wants, so
    // hand back the original untouched. The exception is a resize: smaller
    // dimensions were explicitly asked for, so honour them.
    const resized = data.width !== decoded.width;
    if (settings.keepSmallerOriginal && !resized && output.size >= file.size) {
      const kept = new File([file], withSuffix(file.name, settings.suffix), {
        type: file.type,
      });
      return {
        ...base,
        status: 'kept',
        output: kept,
        outputUrl: URL.createObjectURL(kept),
        rejected: {
          size: output.size,
          label: encoderMap[encoderState.type].meta.label,
        },
      };
    }

    return {
      ...base,
      rejected: undefined,
      status: 'done',
      output,
      outputUrl: URL.createObjectURL(output),
    };
  }

  private finishedItems(): Item[] {
    return this.state.items.filter(
      (item) =>
        (item.status === 'done' || item.status === 'kept') && item.output,
    );
  }

  private onDownloadZip = async () => {
    const finished = this.finishedItems();
    if (finished.length === 0 || this.state.zipping) return;
    this.setState({ zipping: true });
    try {
      const names = uniqueNames(finished.map((item) => item.output!.name));
      const zip = await createZip(
        finished.map((item, i) => ({ name: names[i], blob: item.output! })),
      );
      const url = URL.createObjectURL(zip);
      const a = document.createElement('a');
      a.href = url;
      a.download = `squooshed-${new Date().toISOString().slice(0, 10)}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      this.props.showSnack(`Couldn't create zip: ${err}`);
    } finally {
      this.setState({ zipping: false });
    }
  };

  private onSaveToFolder = async () => {
    const finished = this.finishedItems();
    if (finished.length === 0) return;
    let dir: any;
    try {
      dir = await (window as any).showDirectoryPicker({
        mode: 'readwrite',
        id: 'squoosh-batch',
        startIn: 'pictures',
      });
    } catch (err) {
      return; // User cancelled.
    }
    try {
      const names = uniqueNames(finished.map((item) => item.output!.name));
      for (const [i, item] of finished.entries()) {
        const handle = await dir.getFileHandle(names[i], { create: true });
        const writable = await handle.createWritable();
        await writable.write(item.output!);
        await writable.close();
      }
      this.props.showSnack(
        `Saved ${finished.length} image${
          finished.length === 1 ? '' : 's'
        } to "${dir.name}"`,
        { timeout: 4000 },
      );
    } catch (err) {
      this.props.showSnack(`Couldn't save: ${err}`);
    }
  };

  private onRemove = (id: number) => {
    const item = this.state.items.find((i) => i.id === id);
    if (item) this.revokeItem(item);
    const items = this.state.items.filter((i) => i.id !== id);
    this.setState({ items });
    if (items.length === 0) this.props.onBack();
  };

  private onClear = () => {
    this.props.onBack();
  };

  private onRetry = (id: number) => {
    this.updateItem(id, { status: 'queued', error: undefined });
    this.scheduleRun(0);
  };

  private onOpenInEditor = async (item: Item) => {
    const mime = (await sniffMimeType(item.file)) || item.file.type;
    // Open with what the panel shows, applied or not.
    this.props.onOpenInEditor(
      item.file,
      this.encoderStateFor(mime, this.state.settings),
    );
  };

  private onAddClick = () => this.fileInput?.click();

  private onFileInputChange = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files || []);
    input.value = '';
    this.addFiles(files);
  };

  private onFormatChange = (event: Event) => {
    const format = (event.currentTarget as HTMLSelectElement).value as Format;
    this.updateSettings({ ...this.state.settings, format });
  };

  private onEncoderOptionsChange = (options: EncoderOptions) => {
    const { settings } = this.state;
    if (settings.format === 'auto') return;
    this.updateSettings({
      ...settings,
      encoderOptions: {
        ...settings.encoderOptions,
        [settings.format]: options,
      },
    });
  };

  private onResetEncoderOptions = () => {
    const { settings } = this.state;
    if (settings.format === 'auto') return;
    const encoderOptions = { ...settings.encoderOptions };
    delete encoderOptions[settings.format];
    this.updateSettings({ ...settings, encoderOptions });
  };

  private onResizeToggle = (event: Event) => {
    const enabled = (event.currentTarget as HTMLInputElement).checked;
    const { settings } = this.state;
    this.updateSettings({
      ...settings,
      resize: { ...settings.resize, enabled },
    });
  };

  private onResizeDim = (key: 'maxWidth' | 'maxHeight', event: Event) => {
    const value = Math.max(
      0,
      Math.round(Number((event.currentTarget as HTMLInputElement).value) || 0),
    );
    const { settings } = this.state;
    this.updateSettings({
      ...settings,
      resize: { ...settings.resize, [key]: value },
    });
  };

  private onResizePreset = (size: number) => {
    const { settings } = this.state;
    this.updateSettings({
      ...settings,
      resize: { enabled: true, maxWidth: size, maxHeight: size },
    });
  };

  private onQuantizeToggle = (event: Event) => {
    const enabled = (event.currentTarget as HTMLInputElement).checked;
    const { settings } = this.state;
    this.updateSettings({
      ...settings,
      quantize: { ...settings.quantize, enabled },
    });
  };

  private onQuantizeOptions = (opts: any) => {
    const { settings } = this.state;
    this.updateSettings({
      ...settings,
      quantize: { ...settings.quantize, ...opts },
    });
  };

  private onKeepToggle = (event: Event) => {
    const keepSmallerOriginal = (event.currentTarget as HTMLInputElement)
      .checked;
    this.updateSettings({ ...this.state.settings, keepSmallerOriginal });
  };

  private onSuffixChange = (event: Event) => {
    const suffix = (event.currentTarget as HTMLInputElement).value.replace(
      /[\\/:*?"<>|]/g,
      '',
    );
    this.updateSettings({ ...this.state.settings, suffix });
  };

  private onListDragOver = (event: DragEvent) => {
    if (!this.state.dragOverList) this.setState({ dragOverList: true });
    event.preventDefault();
  };

  private onListDragLeave = () => this.setState({ dragOverList: false });

  private renderSettings() {
    const { settings, supported } = this.state;
    const isAuto = settings.format === 'auto';
    const encoderType: EncoderType | undefined =
      settings.format === 'auto' ? undefined : settings.format;
    const encoder = encoderType && encoderMap[encoderType];
    const EncoderOptionComponent =
      encoder && 'Options' in encoder ? (encoder.Options as any) : undefined;
    const encoderOptions =
      encoderType &&
      (settings.encoderOptions[encoderType] || encoder!.meta.defaultOptions);
    const customised = encoderType && !!settings.encoderOptions[encoderType];

    const entries = supported ? (Object.keys(supported) as EncoderType[]) : [];
    const featured = featuredFormats.filter((f) => entries.includes(f));
    const others = entries.filter((f) => !featured.includes(f));

    return (
      <div class={`${optStyle.optionsScroller} ${style.settingsScroller}`}>
        <h3 class={optStyle.optionsTitle}>
          <div class={optStyle.titleAndButtons}>
            Output format
            {customised && (
              <button
                class={style.linkButton}
                onClick={this.onResetEncoderOptions}
                title="Reset this format's options to defaults"
              >
                Reset
              </button>
            )}
          </div>
        </h3>
        <section class={`${optStyle.optionOneCell} ${optStyle.optionsSection}`}>
          {supported ? (
            <Select
              value={settings.format}
              onChange={this.onFormatChange}
              large
            >
              <option value="auto">Match original format</option>
              <optgroup label="Recommended">
                {featured.map((type) => (
                  <option value={type}>{encoderMap[type].meta.label}</option>
                ))}
              </optgroup>
              <optgroup label="More">
                {others.map((type) => (
                  <option value={type}>{encoderMap[type].meta.label}</option>
                ))}
              </optgroup>
            </Select>
          ) : (
            <Select large>
              <option>Loading...</option>
            </Select>
          )}
        </section>
        {isAuto && (
          <p class={style.hint}>
            JPEG and HEIC → MozJPEG, PNG → OxiPNG, WebP → WebP, AVIF → AVIF,
            using each format's saved quality settings. Anything else becomes
            WebP.
          </p>
        )}
        <Expander>
          {EncoderOptionComponent && (
            <EncoderOptionComponent
              options={encoderOptions}
              onChange={this.onEncoderOptionsChange}
            />
          )}
        </Expander>

        <h3 class={optStyle.optionsTitle}>Edit</h3>
        <label class={optStyle.sectionEnabler}>
          Limit size
          <Toggle
            checked={settings.resize.enabled}
            onChange={this.onResizeToggle}
          />
        </label>
        <Expander>
          {settings.resize.enabled ? (
            <div class={optStyle.optionsSection}>
              <div class={style.dimRow}>
                <label class={style.dimField}>
                  <span>Max width</span>
                  <input
                    class={optStyle.textField}
                    type="number"
                    min="0"
                    value={settings.resize.maxWidth || ''}
                    placeholder="Any"
                    onChange={(e) => this.onResizeDim('maxWidth', e)}
                  />
                </label>
                <span class={style.dimTimes}>×</span>
                <label class={style.dimField}>
                  <span>Max height</span>
                  <input
                    class={optStyle.textField}
                    type="number"
                    min="0"
                    value={settings.resize.maxHeight || ''}
                    placeholder="Any"
                    onChange={(e) => this.onResizeDim('maxHeight', e)}
                  />
                </label>
              </div>
              <div class={style.presets}>
                {[640, 1280, 1920, 2560, 3840].map((size) => (
                  <button
                    class={`${style.chip} ${
                      settings.resize.maxWidth === size &&
                      settings.resize.maxHeight === size
                        ? style.chipActive
                        : ''
                    }`}
                    onClick={() => this.onResizePreset(size)}
                  >
                    {size}
                  </button>
                ))}
              </div>
              <p class={style.hint}>
                Images keep their aspect ratio and are never enlarged.
              </p>
            </div>
          ) : null}
        </Expander>

        <label class={optStyle.sectionEnabler}>
          Reduce palette
          <Toggle
            checked={settings.quantize.enabled}
            onChange={this.onQuantizeToggle}
          />
        </label>
        <Expander>
          {settings.quantize.enabled ? (
            <QuantOptionsComponent
              options={settings.quantize}
              onChange={this.onQuantizeOptions}
            />
          ) : null}
        </Expander>

        <h3 class={optStyle.optionsTitle}>Output</h3>
        <label class={optStyle.sectionEnabler}>
          Never make files bigger
          <Toggle
            checked={settings.keepSmallerOriginal}
            onChange={this.onKeepToggle}
          />
        </label>
        {settings.keepSmallerOriginal && (
          <p class={style.hint}>
            If a compressed file comes out bigger, the original is kept as it
            is. Resized images always use the new size.
          </p>
        )}
        <div class={optStyle.optionsSection}>
          <label class={optStyle.optionTextFirst}>
            Name suffix
            <input
              class={optStyle.textField}
              type="text"
              value={settings.suffix}
              placeholder="e.g. -min"
              onChange={this.onSuffixChange}
            />
          </label>
        </div>
      </div>
    );
  }

  private renderItem(item: Item) {
    const out = item.output;
    const change = out ? percentChange(item.file.size, out.size) : 0;
    const busy = item.status === 'working' || item.status === 'queued';

    return (
      <li
        class={`${style.item} ${
          item.status === 'error' ? style.itemError : ''
        }`}
        key={item.id}
      >
        <button
          class={style.thumb}
          onClick={() => this.onOpenInEditor(item)}
          title="Compare and fine-tune in the editor"
        >
          <img
            src={
              item.outputUrl && out && /jpeg|png|webp|avif|gif/.test(out.type)
                ? item.outputUrl
                : item.thumbUrl
            }
            alt=""
            // Browsers can't show some inputs (e.g. HEIC) until converted.
            onError={(e) =>
              ((e.currentTarget as HTMLImageElement).style.opacity = '0')
            }
            onLoad={(e) =>
              ((e.currentTarget as HTMLImageElement).style.opacity = '')
            }
            loading="lazy"
            decoding="async"
          />
          {busy && (
            <span class={style.thumbOverlay}>
              {item.status === 'working' ? (
                <loading-spinner class={style.spinner} />
              ) : null}
            </span>
          )}
        </button>

        <div class={style.itemMain}>
          <div class={style.itemName} title={item.file.name}>
            {item.file.name}
          </div>
          <div class={style.itemMeta}>
            {item.inWidth && (
              <span>
                {item.inWidth}×{item.inHeight}
                {item.outWidth !== item.inWidth &&
                  ` → ${item.outWidth}×${item.outHeight}`}
              </span>
            )}
            {out && <span class={style.ext}>{out.name.split('.').pop()}</span>}
            {item.status === 'kept' && (
              <span
                class={style.keptNote}
                title="The compressed file was bigger than the original, so the original was kept unchanged."
              >
                Original kept · {item.rejected?.label} would be{' '}
                {item.rejected ? formatBytes(item.rejected.size) : 'bigger'}
              </span>
            )}
            {item.status === 'error' && (
              <span class={style.errorNote}>{item.error}</span>
            )}
            {item.status === 'queued' && <span>Waiting...</span>}
            {item.status === 'working' && <span>Compressing...</span>}
          </div>
        </div>

        <div class={style.sizes}>
          <span class={style.sizeBefore}>{formatBytes(item.file.size)}</span>
          {out && !busy && (
            <Fragment>
              <span class={style.sizeArrow}>→</span>
              <span class={style.sizeAfter}>{formatBytes(out.size)}</span>
            </Fragment>
          )}
        </div>

        <div class={style.badgeCell}>
          {out && !busy && (
            <span
              class={`${style.badge} ${change > 0 ? style.badgeBad : ''} ${
                change === 0 ? style.badgeNeutral : ''
              }`}
            >
              {change > 0 ? `+${change}` : change}%
            </span>
          )}
        </div>

        <div class={style.itemActions}>
          {item.status === 'error' ? (
            <button
              class={style.iconButton}
              onClick={() => this.onRetry(item.id)}
              title="Retry"
            >
              <svg viewBox="0 0 24 24">
                <path d="M17.65 6.35A7.96 7.96 0 0012 4a8 8 0 108 8h-2a6 6 0 11-1.76-4.24L13 11h7V4l-2.35 2.35z" />
              </svg>
            </button>
          ) : (
            <a
              class={`${style.iconButton} ${
                !out || busy ? style.disabled : ''
              }`}
              href={out && !busy ? item.outputUrl : undefined}
              download={out ? out.name : undefined}
              title="Download"
            >
              <svg viewBox="0 0 24 24">
                <path d="M19 12v7H5v-7H3v7c0 1.1.9 2 2 2h14a2 2 0 002-2v-7h-2zm-6 .7l2.6-2.6 1.4 1.4-5 5-5-5 1.4-1.4 2.6 2.6V3h2v9.7z" />
              </svg>
            </a>
          )}
          <button
            class={style.iconButton}
            onClick={() => this.onRemove(item.id)}
            title="Remove from batch"
          >
            <svg viewBox="0 0 24 24">
              <path d="M19 6.4L17.6 5 12 10.6 6.4 5 5 6.4l5.6 5.6L5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6z" />
            </svg>
          </button>
        </div>
      </li>
    );
  }

  render({ onBack }: Props, { items, zipping }: State) {
    const finished = this.finishedItems();
    const doneCount = items.filter(
      (i) => i.status === 'done' || i.status === 'kept' || i.status === 'error',
    ).length;
    const working = doneCount < items.length;
    const totalBefore = finished.reduce((s, i) => s + i.file.size, 0);
    const totalAfter = finished.reduce((s, i) => s + i.output!.size, 0);
    const saved = totalBefore ? percentChange(totalBefore, totalAfter) : 0;
    const canSaveFolder = 'showDirectoryPicker' in window;
    const progress = items.length ? doneCount / items.length : 0;
    const dirty = this.isDirty();

    return (
      <div class={style.batch}>
        <input
          class={style.hidden}
          type="file"
          accept="image/*,.heic,.heif,.jxl,.qoi,.wp2"
          multiple
          ref={(el) => (this.fileInput = el || undefined)}
          onChange={this.onFileInputChange}
        />
        <header class={style.header}>
          <button class={style.backButton} onClick={onBack} title="Back">
            <svg viewBox="0 0 24 24">
              <path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z" />
            </svg>
          </button>
          <div class={style.summary}>
            <h1 class={style.title}>
              {items.length} image{items.length === 1 ? '' : 's'}
            </h1>
            <div class={style.summaryLine}>
              {working ? (
                <span>
                  Compressing {doneCount}/{items.length}...
                </span>
              ) : finished.length ? (
                <span>
                  {formatBytes(totalBefore)} → {formatBytes(totalAfter)}
                  <strong class={saved > 0 ? style.bad : style.good}>
                    {' '}
                    {saved > 0 ? `+${saved}` : saved}%
                  </strong>
                  {totalBefore > totalAfter &&
                    ` · ${formatBytes(totalBefore - totalAfter)} saved`}
                </span>
              ) : (
                <span>Nothing compressed yet</span>
              )}
            </div>
          </div>
          <div class={style.headerActions}>
            <button class={style.secondaryButton} onClick={this.onAddClick}>
              <svg viewBox="0 0 24 24">
                <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
              </svg>
              <span>Add</span>
            </button>
            <button class={style.secondaryButton} onClick={this.onClear}>
              <span>Clear</span>
            </button>
            {canSaveFolder && (
              <button
                class={style.secondaryButton}
                onClick={this.onSaveToFolder}
                disabled={finished.length === 0 || working}
                title="Save every image into a folder you choose"
              >
                <svg viewBox="0 0 24 24">
                  <path d="M10 4H4a2 2 0 00-2 2v12c0 1.1.9 2 2 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z" />
                </svg>
                <span>Save to folder</span>
              </button>
            )}
            <button
              class={style.primaryButton}
              onClick={this.onDownloadZip}
              disabled={finished.length === 0 || working || zipping}
              title="Download all as .zip (⌘S)"
            >
              <svg viewBox="0 0 24 24">
                <path d="M19 12v7H5v-7H3v7c0 1.1.9 2 2 2h14a2 2 0 002-2v-7h-2zm-6 .7l2.6-2.6 1.4 1.4-5 5-5-5 1.4-1.4 2.6 2.6V3h2v9.7z" />
              </svg>
              <span>{zipping ? 'Zipping...' : 'Download all'}</span>
            </button>
          </div>
          <div
            class={style.progress}
            style={{
              transform: `scaleX(${progress})`,
              opacity: working ? 1 : 0,
            }}
          />
        </header>

        <main
          class={`${style.listArea} ${
            this.state.dragOverList ? style.dragOver : ''
          }`}
          onDragOver={this.onListDragOver}
          onDragLeave={this.onListDragLeave}
          onDrop={this.onListDragLeave}
        >
          <ul class={style.list}>
            {items.map((item) => this.renderItem(item))}
          </ul>
          <button class={style.addMore} onClick={this.onAddClick}>
            Drop, paste or <u>choose</u> more images
          </button>
        </main>

        <aside class={style.settings}>
          {this.renderSettings()}
          <div class={`${style.applyBar} ${dirty ? style.applyBarShown : ''}`}>
            <div class={style.applyText}>Settings changed</div>
            <button
              class={style.secondaryButton}
              onClick={this.onDiscard}
              tabIndex={dirty ? 0 : -1}
            >
              Discard
            </button>
            <button
              class={style.primaryButton}
              onClick={this.onApply}
              tabIndex={dirty ? 0 : -1}
              title="Re-compress all images with these settings (⌘↵)"
            >
              Apply to {items.length}
            </button>
          </div>
        </aside>
      </div>
    );
  }
}
