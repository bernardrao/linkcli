import { createPrivateKey, X509Certificate } from 'node:crypto';
import path from 'node:path';

import type {
  CliApplication,
  CliEnvironment,
  CliFileSystem,
  CliOutput,
  CliPackageMetadata,
  SandboxCommandService,
} from '@/shared/types.js';
import { readBasePath, terminalTextStyles } from '@/shared/utils.js';

type CliServiceDependencies = {
  applicationRoot: string;
  defaultDatabasePath: string;
  homeDirectory: string;
  packageMetadata: CliPackageMetadata;
  environment: CliEnvironment;
  fileSystem: CliFileSystem;
  output: CliOutput;
  sandboxService: SandboxCommandService;
  getLatestPackageVersion(): Promise<string>;
  updateGlobalPackage(): void;
  startServer(): Promise<void>;
  startBrowserUseMcp(): Promise<void>;
  /** Runs the terminal chat client (`linkcli attach`); resolves with its exit code. */
  attachToSession(argumentsList: string[]): Promise<number>;
};

type ParsedCliArguments = {
  command: string;
  options: {
    serverPort?: string;
    databasePath?: string;
    https?: boolean;
  };
  remainingArguments: string[];
  /** First option the parser did not recognise; the CLI refuses to run rather than ignore it. */
  unknownOption?: string;
};

// Commands a mistyped `--<command>` option is pointed back to.
const CLI_COMMAND_NAMES = ['start', 'status', 'info', 'help', 'version', 'update', 'attach', 'sandbox'];

function parseCliArguments(argumentsList: string[]): ParsedCliArguments {
  const parsedArguments: ParsedCliArguments = {
    command: 'start',
    options: {},
    remainingArguments: [],
  };

  for (let argumentIndex = 0; argumentIndex < argumentsList.length; argumentIndex += 1) {
    const argument = argumentsList[argumentIndex];
    if (argument === '--port' || argument === '-p') {
      parsedArguments.options.serverPort = argumentsList[++argumentIndex];
    } else if (argument.startsWith('--port=')) {
      parsedArguments.options.serverPort = argument.slice('--port='.length);
    } else if (argument === '--database-path') {
      parsedArguments.options.databasePath = argumentsList[++argumentIndex];
    } else if (argument.startsWith('--database-path=')) {
      parsedArguments.options.databasePath = argument.slice('--database-path='.length);
    } else if (argument === '--https') {
      parsedArguments.options.https = true;
    } else if (argument === '--http') {
      parsedArguments.options.https = false;
    } else if (argument === '--help' || argument === '-h') {
      parsedArguments.command = 'help';
    } else if (argument === '--version' || argument === '-v') {
      parsedArguments.command = 'version';
    } else if (argument.startsWith('-')) {
      // An ignored option used to fall through to `start`, so a typo such as
      // `--status` launched a second server in the foreground.
      parsedArguments.unknownOption ??= argument;
    } else {
      parsedArguments.command = argument;
      if (argument === 'sandbox' || argument === 'attach') {
        parsedArguments.remainingArguments = argumentsList.slice(argumentIndex + 1);
        break;
      }
    }
  }

  return parsedArguments;
}

function isNewerVersion(candidateVersion: string, currentVersion: string): boolean {
  const candidateParts = candidateVersion.split('.').map(Number);
  const currentParts = currentVersion.split('.').map(Number);
  for (let partIndex = 0; partIndex < 3; partIndex += 1) {
    if (candidateParts[partIndex] > currentParts[partIndex]) return true;
    if (candidateParts[partIndex] < currentParts[partIndex]) return false;
  }
  return false;
}

function showStatus(dependencies: CliServiceDependencies): void {
  const { environment, fileSystem, output } = dependencies;
  const databasePath = environment.DATABASE_PATH || dependencies.defaultDatabasePath;
  const databaseExists = fileSystem.pathExists(databasePath);
  const claudeProjectsPath = path.join(dependencies.homeDirectory, '.claude', 'projects');
  // The same file load-env.ts reads: the packaged build points CLOUDCLI_ENV_FILE at ~/.linkcli/.env.
  const environmentFilePath = environment.CLOUDCLI_ENV_FILE || path.join(dependencies.applicationRoot, '.env');
  const httpsEnabled = isHttpsSettingOn(environment.HTTPS);
  const serverPort = environment.SERVER_PORT || environment.PORT || '3001';
  let basePath = '';
  try {
    basePath = readBasePath(environment.BASE_PATH);
  } catch (error) {
    output.log(`\n${terminalTextStyles.error('[ERROR]')} ${error instanceof Error ? error.message : String(error)}`);
  }

  output.log(`\n${terminalTextStyles.bright('LinkCli - Status')}\n`);
  output.log(terminalTextStyles.dim('═'.repeat(60)));
  output.log(`\n${terminalTextStyles.info('[INFO]')} Version: ${terminalTextStyles.bright(dependencies.packageMetadata.version)}`);
  output.log(`\n${terminalTextStyles.info('[INFO]')} Installation Directory:`);
  output.log(`       ${terminalTextStyles.dim(dependencies.applicationRoot)}`);
  output.log(`\n${terminalTextStyles.info('[INFO]')} Database Location:`);
  output.log(`       ${terminalTextStyles.dim(databasePath)}`);
  output.log(`       Status: ${databaseExists
    ? terminalTextStyles.ok('[OK] Exists')
    : terminalTextStyles.warn('[WARN] Not created yet (will be created on first run)')}`);

  if (databaseExists) {
    const databaseStats = fileSystem.getFileStats(databasePath);
    output.log(`       Size: ${terminalTextStyles.dim(`${(databaseStats.size / 1024).toFixed(2)} KB`)}`);
    output.log(`       Modified: ${terminalTextStyles.dim(databaseStats.modifiedAt.toLocaleString())}`);
  }

  output.log(`\n${terminalTextStyles.info('[INFO]')} Configuration:`);
  output.log(`       SERVER_PORT: ${terminalTextStyles.bright(environment.SERVER_PORT || environment.PORT || '3001')} ${terminalTextStyles.dim(environment.SERVER_PORT || environment.PORT ? '' : '(default)')}`);
  output.log(`       DATABASE_PATH: ${terminalTextStyles.dim(environment.DATABASE_PATH || '(using default location)')}`);
  output.log(`       CLAUDE_CLI_PATH: ${terminalTextStyles.dim(environment.CLAUDE_CLI_PATH || 'claude (default)')}`);
  output.log(`       CONTEXT_WINDOW: ${terminalTextStyles.dim(environment.CONTEXT_WINDOW || '160000 (default)')}`);
  output.log(`       BASE_PATH: ${terminalTextStyles.dim((basePath || '/') + (environment.BASE_PATH === undefined ? ' (default)' : ''))}`);
  showHttpsStatus(dependencies, httpsEnabled);
  output.log(`\n${terminalTextStyles.info('[INFO]')} Claude Projects Folder:`);
  output.log(`       ${terminalTextStyles.dim(claudeProjectsPath)}`);
  output.log(`       Status: ${fileSystem.pathExists(claudeProjectsPath)
    ? terminalTextStyles.ok('[OK] Exists')
    : terminalTextStyles.warn('[WARN] Not found')}`);
  output.log(`\n${terminalTextStyles.info('[INFO]')} Configuration File:`);
  output.log(`       ${terminalTextStyles.dim(environmentFilePath)}`);
  output.log(`       Status: ${fileSystem.pathExists(environmentFilePath)
    ? terminalTextStyles.ok('[OK] Exists')
    : terminalTextStyles.dim('Not found (optional)')}`);
  if (fileSystem.pathExists(SERVICE_SETTINGS_FILE)) {
    // systemd reads this file for the service; a shell running `linkcli status` does not.
    output.log(`       ${terminalTextStyles.dim(SERVICE_SETTINGS_FILE)} ${terminalTextStyles.dim('(service settings, read by systemd only)')}`);
    output.log(`       ${terminalTextStyles.dim('To see the service\'s view: set -a; . /etc/default/linkcli; set +a; linkcli status')}`);
  }
  output.log(`\n${terminalTextStyles.dim('═'.repeat(60))}`);
  output.log(`\n${terminalTextStyles.tip('[TIP]')} Hints:`);
  output.log(`      ${terminalTextStyles.dim('>')} Use ${terminalTextStyles.bright('linkcli --port 8080')} to run on a custom port`);
  output.log(`      ${terminalTextStyles.dim('>')} Use ${terminalTextStyles.bright('linkcli --database-path /path/to/db')} for custom database`);
  output.log(`      ${terminalTextStyles.dim('>')} Run ${terminalTextStyles.bright('linkcli help')} for all options`);
  output.log(`      ${terminalTextStyles.dim('>')} Access the UI at ${httpsEnabled ? 'https' : 'http'}://localhost:${serverPort}${basePath}/\n`);
}

// Settings file the deb's systemd unit loads (EnvironmentFile=).
const SERVICE_SETTINGS_FILE = '/etc/default/linkcli';

/** Mirrors isHttpsEnabled() in the https module: HTTPS is on unless HTTPS is 0/false/no/off. */
function isHttpsSettingOn(value: string | undefined): boolean {
  return !/^(0|false|no|off)$/i.test(String(value ?? '').trim());
}

function describeReadError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return 'file not found';
  if (code === 'EACCES') return 'permission denied (the service user must be able to read it)';
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prints which certificate HTTPS serves and, for HTTPS_CERT_FILE/HTTPS_KEY_FILE,
 * whether both files are readable, whom the certificate is for, when it expires
 * and whether the key belongs to it — the checks that otherwise only fail at startup.
 */
function showHttpsStatus(dependencies: CliServiceDependencies, httpsEnabled: boolean): void {
  const { environment, fileSystem, output } = dependencies;
  output.log(`\n${terminalTextStyles.info('[INFO]')} HTTPS:`);
  if (!httpsEnabled) {
    output.log(`       ${terminalTextStyles.dim('Off (HTTPS=' + environment.HTTPS + ')')}`);
    return;
  }

  const certFile = environment.HTTPS_CERT_FILE;
  const keyFile = environment.HTTPS_KEY_FILE;
  if (!certFile && !keyFile) {
    const directory = environment.HTTPS_CERT_DIR || path.join(path.dirname(dependencies.defaultDatabasePath), 'tls');
    output.log(`       Certificate: ${terminalTextStyles.dim('generated by the local CA in ' + directory)}`);
    output.log(`       ${terminalTextStyles.dim('Devices must trust ' + path.join(directory, 'ca.crt') + ' once')}`);
    return;
  }
  if (!certFile || !keyFile) {
    output.log(`       ${terminalTextStyles.error('[ERROR]')} HTTPS_CERT_FILE and HTTPS_KEY_FILE must be set together`);
    return;
  }

  output.log(`       Certificate: ${terminalTextStyles.dim(certFile)}`);
  let certificate: X509Certificate | null = null;
  try {
    certificate = new X509Certificate(fileSystem.readTextFile(certFile));
    const daysLeft = Math.floor((Date.parse(certificate.validTo) - Date.now()) / 86_400_000);
    const expiry = `${new Date(certificate.validTo).toISOString().slice(0, 10)} (${daysLeft} days left)`;
    output.log(`       Status: ${daysLeft < 0 ? terminalTextStyles.error('[ERROR] Expired') : terminalTextStyles.ok('[OK] Readable')}`);
    output.log(`       Names: ${terminalTextStyles.dim(certificate.subjectAltName || certificate.subject)}`);
    output.log(`       Issuer: ${terminalTextStyles.dim(certificate.issuer.replace(/\n/g, ', '))}`);
    output.log(`       Expires: ${daysLeft < 14 ? terminalTextStyles.warn(expiry) : terminalTextStyles.dim(expiry)}`);
  } catch (error) {
    output.log(`       Status: ${terminalTextStyles.error('[ERROR] ' + describeReadError(error))}`);
  }

  output.log(`       Key: ${terminalTextStyles.dim(keyFile)}`);
  try {
    const privateKey = createPrivateKey(fileSystem.readTextFile(keyFile));
    if (certificate && !certificate.checkPrivateKey(privateKey)) {
      output.log(`       Status: ${terminalTextStyles.error('[ERROR] Does not belong to the certificate above')}`);
    } else {
      output.log(`       Status: ${terminalTextStyles.ok(certificate ? '[OK] Readable, matches the certificate' : '[OK] Readable')}`);
    }
  } catch (error) {
    output.log(`       Status: ${terminalTextStyles.error('[ERROR] ' + describeReadError(error))}`);
  }
}

function showHelp(dependencies: CliServiceDependencies): void {
  dependencies.output.log(`
╔═══════════════════════════════════════════════════════════════╗
║                  LinkCli - Command Line Tool                  ║
╚═══════════════════════════════════════════════════════════════╝

Usage:
  linkcli [command] [options]

Commands:
  start            Start the LinkCli server (default)
  sandbox          Manage Docker sandbox environments
  attach <session> Chat in a session from this terminal, live with the web page
                   (--project <path> starts a new one; asks for your LinkCli sign-in)
  browser-use-mcp  Run Browser MCP stdio server
  status           Show configuration and data locations
  update           Update to the latest version
  help             Show this help information
  version          Show version information

Options:
  -p, --port <port>           Set server port (default: 3001)
  --database-path <path>      Set custom database location
  --https                     Serve HTTPS with a generated local CA certificate (default)
  --http                      Serve plain HTTP only (no certificate)
  -h, --help                  Show this help information
  -v, --version               Show version information

Examples:
  $ linkcli                           # Start with defaults
  $ linkcli --port 8080               # Start on port 8080
  $ linkcli --http                    # Start without HTTPS
  $ linkcli sandbox ~/my-project      # Run in a Docker sandbox
  $ linkcli status                    # Show configuration

Environment Variables:
  SERVER_PORT         Set server port (default: 3001)
  PORT                Set server port (default: 3001) (LEGACY)
  BASE_PATH           URL path the UI and API live under (default: /linkcli);
                      / serves from the root. Other paths answer 404
  DATABASE_PATH       Set custom database location
  CLAUDE_CLI_PATH     Set custom Claude CLI path
  CONTEXT_WINDOW      Fallback context window size (default: 160000)
  HTTPS               false to serve plain HTTP only (same as --http); default true
  HTTPS_HOSTS         Extra host names/IPs for the generated certificate (comma-separated)
  HTTPS_CERT_FILE     Use your own certificate (full-chain PEM) instead of the generated one;
                      renewals are picked up within an hour
  HTTPS_KEY_FILE      Private key (PEM) for HTTPS_CERT_FILE
  TERMINAL_AUTH       Shell tab Terminal mode: os (default) asks for the OS password
                      first (su, or login when running as root); none skips it
  SHELL_AGENT_MODE    Shell tab agent mode: shared (default) chats in the server's own
                      session, like linkcli attach; native runs the provider's CLI

Documentation:
  ${dependencies.packageMetadata.homepage || 'https://github.com/bernardrao/vlink-cli'}

Report Issues:
  ${dependencies.packageMetadata.bugsUrl || 'https://github.com/bernardrao/vlink-cli/issues'}
`);
}

/**
 * Creates the top-level CLI command service used by the CLI composition root
 * and unit tests. Every filesystem, subprocess, environment, output, and
 * cross-module startup dependency is explicit and required.
 */
export function createCliService(dependencies: CliServiceDependencies): CliApplication {
  const checkForUpdates = async (silent = false): Promise<boolean> => {
    try {
      const latestVersion = await dependencies.getLatestPackageVersion();
      const currentVersion = dependencies.packageMetadata.version;
      if (isNewerVersion(latestVersion, currentVersion)) {
        dependencies.output.log(`\n${terminalTextStyles.warn('[UPDATE]')} New version available: ${terminalTextStyles.bright(latestVersion)} (current: ${currentVersion})`);
        dependencies.output.log(`         Run ${terminalTextStyles.bright('linkcli update')} to update\n`);
        return true;
      }
      if (!silent) {
        dependencies.output.log(`${terminalTextStyles.ok('[OK]')} You are on the latest version (${currentVersion})`);
      }
      return false;
    } catch {
      if (!silent) {
        dependencies.output.log(`${terminalTextStyles.warn('[WARN]')} Could not check for updates`);
      }
      return false;
    }
  };

  const updatePackage = async (): Promise<void> => {
    dependencies.output.log(`${terminalTextStyles.info('[INFO]')} Checking for updates...`);
    const hasUpdate = await checkForUpdates(true);
    if (!hasUpdate) {
      dependencies.output.log(`${terminalTextStyles.ok('[OK]')} Already on the latest version (${dependencies.packageMetadata.version})`);
      return;
    }

    try {
      dependencies.output.log(`${terminalTextStyles.info('[INFO]')} Updating ${dependencies.packageMetadata.version}...`);
      dependencies.updateGlobalPackage();
      dependencies.output.log(`${terminalTextStyles.ok('[OK]')} Update complete! Restart linkcli to use the new version.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dependencies.output.error(`${terminalTextStyles.error('[ERROR]')} Update failed: ${message}`);
      dependencies.output.log(`${terminalTextStyles.tip('[TIP]')} Releases: ${dependencies.packageMetadata.homepage || 'https://github.com/bernardrao/vlink-cli'}/releases`);
    }
  };

  return {
    async run(argumentsList) {
      const parsedArguments = parseCliArguments(argumentsList);
      if (parsedArguments.unknownOption) {
        const asCommand = parsedArguments.unknownOption.replace(/^-+/, '').split('=')[0];
        dependencies.output.error(`\n❌ Unknown option: ${parsedArguments.unknownOption}`);
        if (CLI_COMMAND_NAMES.includes(asCommand)) {
          dependencies.output.log(`   Did you mean "linkcli ${asCommand}"? Commands take no dashes.`);
        }
        dependencies.output.log('   Run "linkcli help" for usage information.\n');
        return 1;
      }
      if (parsedArguments.options.serverPort) {
        dependencies.environment.SERVER_PORT = parsedArguments.options.serverPort;
      } else if (!dependencies.environment.SERVER_PORT && dependencies.environment.PORT) {
        dependencies.environment.SERVER_PORT = dependencies.environment.PORT;
      }
      if (parsedArguments.options.databasePath) {
        dependencies.environment.DATABASE_PATH = parsedArguments.options.databasePath;
      }
      if (parsedArguments.options.https !== undefined) {
        dependencies.environment.HTTPS = parsedArguments.options.https ? 'true' : 'false';
      }

      switch (parsedArguments.command) {
        case 'start':
          void checkForUpdates(true);
          await dependencies.startServer();
          return 0;
        case 'sandbox':
          return dependencies.sandboxService.execute(parsedArguments.remainingArguments);
        case 'attach':
          return dependencies.attachToSession(parsedArguments.remainingArguments);
        case 'browser-use-mcp':
          await dependencies.startBrowserUseMcp();
          return 0;
        case 'status':
        case 'info':
          showStatus(dependencies);
          return 0;
        case 'help':
          showHelp(dependencies);
          return 0;
        case 'version':
          dependencies.output.log(dependencies.packageMetadata.version);
          return 0;
        case 'update':
          await updatePackage();
          return 0;
        default:
          dependencies.output.error(`\n❌ Unknown command: ${parsedArguments.command}`);
          dependencies.output.log('   Run "linkcli help" for usage information.\n');
          return 1;
      }
    },
  };
}
