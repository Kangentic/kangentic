import type { UserSetupMatch } from '../../../../shared/error-reporting/user-configuration-error';
import { finalLinesOf, identifyLoginFailure } from '../../shared/user-setup-failure';

export function identifyHermesUserSetupFailure(output: string): UserSetupMatch | null {
  const login = identifyLoginFailure(output, [
    /^It looks like Hermes isn't configured yet(?: -- no API keys or providers found)?[.!]?$/,
    /^Run setup now\? \[Y\/n\]$/,
  ]);
  if (login) return login;
  const line = finalLinesOf(output).find((candidate) =>
    /^Allow this hook to run\? \[y\/N\]:?$/.test(candidate)
    || /^Error: Resume retains gateway session policy; creation overrides are unsupported on resume\..+$/.test(candidate),
  );
  return line ? { failure: 'bad_configuration', line } : null;
}
