import { quoteArg } from '../../../shared/paths';
import { UserConfigurationError } from '../../../../shared/error-reporting/user-configuration-error';
import type { SpawnCommandOptions } from '../../agent-adapter';
import { parseHermesSessionRef } from './session-id';

/**
 * `profile` is the profile a fresh session starts in (Kangentic's own, once it is set up). A resume
 * always uses the profile its session ID recorded, so a conversation never changes profile.
 */
export function buildHermesCommand(options: SpawnCommandOptions, effort?: string, queryFile?: string, profile?: string): string {
  if (options.nonInteractive) throw new UserConfigurationError('Hermes Agent requires an interactive session.');
  const quote = (value: string) => quoteArg(value, options.shell, { multiline: true });
  const command = [quote(options.agentPath), 'chat', '--cli'];
  if (options.resume) {
    const ref = options.sessionId ? parseHermesSessionRef(options.sessionId) : null;
    if (!ref) {
      throw new Error('Cannot resume Hermes without a valid session ID.');
    }
    command.push('--profile', quote(ref.profile), '--resume', quote(ref.id));
  } else {
    if (profile) command.push('--profile', quote(profile));
    if (options.permissionMode === 'bypassPermissions') command.push('--yolo');
    const model = options.model?.trim();
    if (model) command.push(`--model=${quote(model)}`);
    if (effort) command.push('--reasoning', quote(effort));
  }
  if (queryFile) command.push('--query-file', quote(queryFile));
  else if (options.prompt?.trim()) command.push(`--query=${quote(options.prompt)}`);
  return command.join(' ');
}
