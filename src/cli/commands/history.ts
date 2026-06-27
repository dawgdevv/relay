import { Command } from 'commander'
import chalk from 'chalk'

export function registerHistoryCommand(program: Command): void {
  program
    .command('history')
    .description('Show compaction history for a role')
    .requiredOption('--role <name>', 'Role to show history for')
    .action(async (_opts: { role: string }) => {
      console.log(chalk.yellow('relay history: not yet implemented (Phase 6)'))
      console.log(chalk.dim('  This command will be available after the graph writer is complete.'))
    })
}
