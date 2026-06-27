import { Command } from 'commander'
import chalk from 'chalk'

export function registerConnectCommand(program: Command): void {
  program
    .command('connect <roleA> <roleB>')
    .description('Connect two sessions for bidirectional coordination')
    .action(async (_roleA: string, _roleB: string) => {
      console.log(chalk.yellow('relay connect: not yet implemented (Phase 5)'))
      console.log(chalk.dim('  This command will be available after Phase 3–5 are complete.'))
    })
}
