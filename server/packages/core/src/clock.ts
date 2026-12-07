// The only file that may read the real time (09 section 9 item 3); everything else uses `stores.clock.now()`.

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/** A clock tests can move (`POST /v1/test/clock`, 09 section 10 G2). `null` means follow the system clock. */
export class TestClock implements Clock {
  #fixed: Date | null = null;

  now(): Date {
    return this.#fixed === null ? new Date() : new Date(this.#fixed.getTime());
  }

  set(at: Date | null): void {
    this.#fixed = at === null ? null : new Date(at.getTime());
  }

  get(): Date | null {
    return this.#fixed === null ? null : new Date(this.#fixed.getTime());
  }
}
