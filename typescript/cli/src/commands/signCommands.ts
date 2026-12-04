import { readYamlOrJson } from '@hyperlane-xyz/utils/fs';

// Commands that send tx and require a key to sign.
// It's useful to have this listed here so the context

// middleware can request keys up front when required.
export const SIGN_COMMANDS = [
  'apply',
  'create',
  'deploy',
  'send',
  'submit',
  'relayer',
  'rebalancer',
];

// Commands that conditionally require keys based on flags
// (e.g., status only needs keys when --relay is passed; duster skips keys when --dry-run is passed)
export const CONDITIONAL_SIGN_COMMANDS = ['status', 'duster', 'dust'];

export function isSignCommand(argv: any): boolean {
  const command = argv._[0];
  const subCommand = argv._.length > 1 ? argv._[1] : undefined;
  const nestedCommand = argv._.length > 2 ? argv._[2] : undefined;

  const matchedConditional = [command, subCommand, nestedCommand].find(
    (cmd): cmd is string =>
      typeof cmd === 'string' && CONDITIONAL_SIGN_COMMANDS.includes(cmd),
  );
  if (matchedConditional) {
    if (matchedConditional === 'duster' || matchedConditional === 'dust') {
      if (argv.dryRun) {
        return false;
      }
      if (typeof argv.config === 'string' && argv.config.length > 0) {
        try {
          const parsed = readYamlOrJson<Record<string, unknown>>(argv.config);
          if (parsed && typeof parsed === 'object' && parsed.dryRun === true) {
            return false;
          }
        } catch {
          // Defer config parse errors to command execution
        }
      }
      return true;
    }
    return !!argv.relay;
  }

  return !!(
    SIGN_COMMANDS.includes(command) ||
    (subCommand && SIGN_COMMANDS.includes(subCommand)) ||
    (nestedCommand && SIGN_COMMANDS.includes(nestedCommand))
  );
}

export enum CommandType {
  WARP_DEPLOY = 'warp:deploy',
  WARP_READ = 'warp:read',
  WARP_SEND = 'warp:send',
  WARP_APPLY = 'warp:apply',
  WARP_CHECK = 'warp:check',
  WARP_REBALANCER = 'warp:rebalancer',
  WARP_DUSTER = 'warp:duster',
  WARP_DUST = 'warp:dust',
  SEND_MESSAGE = 'send:message',
  STATUS = 'status:',
  SUBMIT = 'submit:',
  RELAYER = 'relayer:',
  CORE_APPLY = 'core:apply',
  CORE_DEPLOY = 'core:deploy',
  CORE_READ = 'core:read',
  CORE_CHECK = 'core:check',
  ICA_DEPLOY = 'ica:deploy',
  ISM_DEPLOY = 'ism:deploy',
  ISM_READ = 'ism:read',
  HOOK_DEPLOY = 'hook:deploy',
  HOOK_APPLY = 'hook:apply',
  HOOK_READ = 'hook:read',
  WARP_ALT_CREATE = 'warp:alt:create',
  WARP_ALT_CHECK = 'warp:alt:check',
  WARP_ALT_READ = 'warp:alt:read',
  WARP_QUOTE_CREATE = 'warp:quote:create',
  WARP_QUOTE_READ = 'warp:quote:read',
}
