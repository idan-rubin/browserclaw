import type { Frame, Page } from 'playwright-core';

type Capture = () => Promise<string>;

interface Attempt {
  capture: Capture;
  resolve: (text: string) => void;
  reject: (error: unknown) => void;
}

interface ArmedWatch {
  page: Page;
  attempt: Attempt;
  until: number;
  reusable: boolean;
  resume?: (abandoned: boolean) => void;
  ended?: Promise<void>;
}

async function abandon(watch: ArmedWatch): Promise<void> {
  watch.resume?.(true);
  await watch.ended;
}

export class FieldWatchHandover {
  readonly sensitiveValues = new Set<string>();
  private waiting?: ArmedWatch;
  private released = false;

  async capture(
    page: Page,
    arm: (capture: Capture) => Promise<string>,
    capture: Capture,
    mainDocumentOnly: boolean,
    until: number,
  ): Promise<string> {
    let waiting = this.waiting;
    this.waiting = undefined;
    if (waiting && (!mainDocumentOnly || waiting.page !== page || !waiting.reusable || waiting.until < until)) {
      await abandon(waiting);
      waiting = undefined;
    }
    if (!mainDocumentOnly) return await arm(capture);
    return await new Promise<string>((resolve, reject) => {
      const attempt = { capture, resolve, reject };
      if (!waiting) {
        this.arm(page, arm, attempt, until);
        return;
      }
      waiting.attempt = attempt;
      const resume = waiting.resume;
      waiting.resume = undefined;
      resume?.(false);
    });
  }

  async release(): Promise<void> {
    this.released = true;
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) await abandon(waiting);
  }

  private arm(page: Page, arm: (capture: Capture) => Promise<string>, attempt: Attempt, until: number): void {
    const watch: ArmedWatch = { page, attempt, until, reusable: true };
    const onFrameNavigated = (frame: Frame) => {
      if (frame === page.mainFrame()) watch.reusable = false;
    };
    const end = () => {
      watch.reusable = false;
      page.off('framenavigated', onFrameNavigated);
    };
    page.on('framenavigated', onFrameNavigated);
    watch.ended = arm(async () => {
      for (;;) {
        try {
          return await watch.attempt.capture();
        } catch (error) {
          if (this.released || !watch.reusable) throw error;
          const abandoned = await new Promise<boolean>((resume) => {
            watch.resume = resume;
            this.waiting = watch;
            watch.attempt.reject(error);
          });
          if (abandoned) throw error;
        }
      }
    }).then(
      (text) => {
        end();
        watch.attempt.resolve(text);
      },
      (error: unknown) => {
        end();
        watch.attempt.reject(error);
      },
    );
  }
}
