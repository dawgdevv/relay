import { Command } from 'commander'
import chalk from 'chalk'

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Show current Tier 1 graph nodes and recent injections')
    .action(async () => {
      console.log(chalk.yellow('relay status: not yet implemented (Phase 6)'))
      console.log(chalk.dim('  This command will be available after the graph writer is complete.'))
    })
}
