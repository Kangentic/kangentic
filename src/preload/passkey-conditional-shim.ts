/**
 * Keeps a page's passkey AUTOFILL request away from the OS, in every Browser
 * surface. Run in the page's main world by the guest preload
 * (`guest-preload.ts`), before any page script.
 *
 * A sign-in page asks `navigator.credentials.get({ mediation: 'conditional' })`
 * as it loads, so a saved passkey can show in the email field's autofill. Chrome
 * keeps that request silent until the person picks a passkey there. Electron has
 * no autofill UI and ignores `mediation`, so on Windows it hands the request to
 * webauthn.dll, which draws "Choose a passkey" at once on every Google, GitHub
 * and Microsoft sign-in page. Electron also reports the feature as available
 * (`isConditionalMediationAvailable()` resolves true), so well-behaved sites ask.
 * Upstream: electron/electron#47147 and #41472, both closed unfixed.
 *
 * So the page is told the feature is not there, and a page that asks anyway
 * gets what Chrome gives it when nothing is picked: a request that stays pending
 * until the page aborts it. An explicit request, a "Sign in with a passkey"
 * click, passes through unchanged and still reaches Windows Hello and the phone.
 * See decision 51 in `docs/architecture/embedded-browser/decision-log.md`.
 *
 * `contextBridge.executeInMainWorld` sends this function to the page as SOURCE
 * TEXT. It must use no import, no closure over this module and no helper a
 * bundler could add. `tests/unit/passkey-conditional-shim.test.ts` runs it from
 * its own text, and from the minified guest preload, to hold that.
 */
export function suppressConditionalMediation(): void {
  const scope = globalThis as unknown as {
    PublicKeyCredential?: {
      isConditionalMediationAvailable?: () => Promise<boolean>;
      getClientCapabilities?: () => Promise<Record<string, boolean>>;
    };
    CredentialsContainer?: { prototype: Record<string, unknown> };
    DOMException: new (message: string, name: string) => Error;
  };

  const replaceMethod = (owner: object, name: string, replacement: unknown): void => {
    const existing = Object.getOwnPropertyDescriptor(owner, name);
    Object.defineProperty(owner, name, {
      value: replacement,
      writable: existing ? existing.writable !== false : true,
      configurable: existing ? existing.configurable !== false : true,
      enumerable: existing ? existing.enumerable === true : false,
    });
  };

  const publicKeyCredential = scope.PublicKeyCredential;
  if (publicKeyCredential) {
    if (typeof publicKeyCredential.isConditionalMediationAvailable === 'function') {
      replaceMethod(publicKeyCredential, 'isConditionalMediationAvailable', function isConditionalMediationAvailable() {
        return Promise.resolve(false);
      });
    }
    const originalCapabilities = publicKeyCredential.getClientCapabilities;
    if (typeof originalCapabilities === 'function') {
      replaceMethod(publicKeyCredential, 'getClientCapabilities', function getClientCapabilities(this: unknown) {
        return Promise.resolve(originalCapabilities.call(this)).then((capabilities) => {
          const reported: Record<string, boolean> = { ...(capabilities ?? {}) };
          reported.conditionalGet = false;
          reported.conditionalCreate = false;
          return reported;
        });
      });
    }
  }

  const containerPrototype = scope.CredentialsContainer?.prototype;
  if (!containerPrototype) return;

  const withheldRequest = (signal: AbortSignal | undefined): Promise<never> => new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    const abortReason = (): unknown => signal.reason ?? new scope.DOMException('The operation was aborted.', 'AbortError');
    if (signal.aborted) {
      reject(abortReason());
      return;
    }
    signal.addEventListener('abort', () => reject(abortReason()), { once: true });
  });

  for (const methodName of ['get', 'create']) {
    const original = containerPrototype[methodName];
    if (typeof original !== 'function') continue;
    replaceMethod(containerPrototype, methodName, {
      // An object literal's method keeps the original's name (`get`, `create`).
      [methodName](this: unknown, ...callArguments: unknown[]): unknown {
        const options = callArguments[0] as { mediation?: unknown; signal?: AbortSignal } | null | undefined;
        if (options && options.mediation === 'conditional') return withheldRequest(options.signal);
        return (original as (...forwarded: unknown[]) => unknown).apply(this, callArguments);
      },
    }[methodName]);
  }
}
