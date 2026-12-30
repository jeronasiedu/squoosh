import type { FileDropEvent } from 'file-drop-element';
import type SnackBarElement from 'shared/custom-els/snack-bar';
import type { SnackOptions } from 'shared/custom-els/snack-bar';
import type {
  EncoderState,
  ProcessorState,
} from 'client/lazy-app/feature-meta';
import type BatchComponent from 'client/lazy-app/Batch';

import { h, Component } from 'preact';

import { linkRef } from 'shared/prerendered-app/util';
import * as style from './style.css';
import 'add-css:./style.css';
import 'file-drop-element';
import 'shared/custom-els/snack-bar';
import Intro from 'shared/prerendered-app/Intro';
import 'shared/custom-els/loading-spinner';

const ROUTE_EDITOR = '/editor';
const ROUTE_BATCH = '/batch';

const compressPromise = import('client/lazy-app/Compress');
const batchPromise = import('client/lazy-app/Batch');
const swBridgePromise = import('client/lazy-app/sw-bridge');

function back() {
  window.history.back();
}

type View = 'intro' | 'editor' | 'batch';

interface Props {}

interface State {
  awaitingShareTarget: boolean;
  file?: File;
  view: View;
  /** Files the batch view starts with. Undefined when no batch is active. */
  batchFiles?: File[];
  /** Encoder settings handed to the editor when opened from a batch. */
  editorEncoderState?: EncoderState;
  Compress?: typeof import('client/lazy-app/Compress').default;
  Batch?: typeof import('client/lazy-app/Batch').default;
}

export default class App extends Component<Props, State> {
  state: State = {
    awaitingShareTarget: new URL(location.href).searchParams.has(
      'share-target',
    ),
    view: 'intro',
    file: undefined,
    Compress: undefined,
  };

  snackbar?: SnackBarElement;
  batch?: BatchComponent;

  constructor() {
    super();

    compressPromise
      .then((module) => {
        this.setState({ Compress: module.default });
      })
      .catch(() => {
        this.showSnack('Failed to load app');
      });

    batchPromise
      .then((module) => this.setState({ Batch: module.default }))
      .catch(() => {});

    swBridgePromise.then(async ({ offliner, getSharedImages }) => {
      offliner(this.showSnack);
      if (!this.state.awaitingShareTarget) return;
      const files = await getSharedImages();
      // Remove the ?share-target from the URL
      history.replaceState('', '', '/');
      this.setState({ awaitingShareTarget: false });
      this.openFiles(files);
    });

    // Files opened from Finder / Explorer via "Open with" when installed (file_handlers).
    const launchQueue = (window as any).launchQueue;
    if (launchQueue) {
      launchQueue.setConsumer(async (params: { files?: any[] }) => {
        if (!params.files || params.files.length === 0) return;
        const files: File[] = await Promise.all(
          params.files.map((handle) => handle.getFile()),
        );
        this.openFiles(files);
      });
    }

    // Since iOS 10, Apple tries to prevent disabling pinch-zoom. This is great in theory, but
    // really breaks things on Squoosh, as you can easily end up zooming the UI when you mean to
    // zoom the image. Once you've done this, it's really difficult to undo. Anyway, this seems to
    // prevent it.
    document.body.addEventListener('gesturestart', (event: any) => {
      event.preventDefault();
    });

    window.addEventListener('popstate', this.onPopState);
  }

  /**
   * One image opens the side-by-side editor, several open the batch view.
   * Dropping more files while a batch is open adds them to it.
   */
  private openFiles = (files: File[]) => {
    if (files.length === 0) return;
    const { view, batchFiles } = this.state;

    if (batchFiles) {
      this.batch?.addFiles(files);
      if (view === 'editor') back();
      return;
    }

    if (files.length === 1) {
      this.setState({ file: files[0], editorEncoderState: undefined });
      this.navigate('editor');
      return;
    }

    this.setState({ batchFiles: files });
    this.navigate('batch');
  };

  private onFileDrop = ({ files }: FileDropEvent) => {
    if (!files || files.length === 0) return;
    this.openFiles(files);
  };

  private onIntroPickFiles = (files: File[]) => {
    this.openFiles(files);
  };

  private onOpenInEditorFromBatch = (
    file: File,
    encoderState: EncoderState,
  ) => {
    this.setState({ file, editorEncoderState: encoderState });
    this.navigate('editor');
  };

  private onApplyToBatch = (
    encoderState: EncoderState | undefined,
    quantize: ProcessorState['quantize'],
  ) => {
    this.batch?.applyEncoderState(encoderState, quantize);
    back();
  };

  private showSnack = (
    message: string,
    options: SnackOptions = {},
  ): Promise<string> => {
    if (!this.snackbar) throw Error('Snackbar missing');
    return this.snackbar.showSnackbar(message, options);
  };

  private onPopState = () => {
    const path = location.pathname;
    if (path === ROUTE_EDITOR && this.state.file) {
      this.setState({ view: 'editor' });
    } else if (path === ROUTE_BATCH && this.state.batchFiles) {
      this.setState({ view: 'batch' });
    } else {
      // Leaving the batch view ends the batch.
      this.setState({ view: 'intro', batchFiles: undefined });
    }
  };

  private navigate(view: View) {
    if (this.state.view === view) return;
    // Change path, but preserve query string.
    const url = new URL(location.href);
    url.pathname = view === 'editor' ? ROUTE_EDITOR : ROUTE_BATCH;
    history.pushState(null, '', url.href);
    this.setState({ view });
  }

  render(
    {}: Props,
    {
      file,
      view,
      batchFiles,
      editorEncoderState,
      Compress,
      Batch,
      awaitingShareTarget,
    }: State,
  ) {
    const showSpinner =
      awaitingShareTarget ||
      (view === 'editor' && !Compress) ||
      (view === 'batch' && !Batch);
    const editorFromBatch = !!batchFiles;

    return (
      <div class={style.app}>
        <file-drop onfiledrop={this.onFileDrop} class={style.drop} multiple>
          {showSpinner ? (
            <loading-spinner class={style.appLoader} />
          ) : view === 'intro' ? (
            <Intro onFiles={this.onIntroPickFiles} showSnack={this.showSnack} />
          ) : null}
          {/* The batch stays mounted under the editor so its results survive a trip to the editor. */}
          {Batch && batchFiles && (
            <div
              class={style.layer}
              style={{ visibility: view === 'batch' ? '' : 'hidden' }}
            >
              <Batch
                ref={linkRef(this, 'batch')}
                initialFiles={batchFiles}
                active={view === 'batch'}
                showSnack={this.showSnack}
                onBack={back}
                onOpenInEditor={this.onOpenInEditorFromBatch}
              />
            </div>
          )}
          {view === 'editor' && Compress && file && (
            <div class={style.layer}>
              <Compress
                file={file}
                showSnack={this.showSnack}
                onBack={back}
                initialEncoderState={editorEncoderState}
                onApplyToBatch={
                  editorFromBatch ? this.onApplyToBatch : undefined
                }
              />
            </div>
          )}
          <snack-bar ref={linkRef(this, 'snackbar')} />
        </file-drop>
      </div>
    );
  }
}
