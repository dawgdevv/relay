import { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import { getRegistry } from '../../registry/store.js'
import { pingHealth, reconcileRegistry } from '../../registry/health.js'

export function registerListCommand(program: Command): void {
  program
    .command('list')
    .description('List all registered relay sessions with live/dead status')
    .option('--no-reconcile', 'Skip automatic removal of stale sessions')
    .action(async (opts: { reconcile: boolean }) => {
      const spinner = ora('Checking sessions...').start()

      if (opts.reconcile !== false) {
        await reconcileRegistry()
      }

      const registry = getRegistry()
      const roles = Object.keys(registry.sessions)

      spinner.stop()

      if (roles.length === 0) {
        console.log(chalk.yellow('No sessions registered.'))
        console.log(chalk.dim('  Run relay opencode --role <name> to start a session.'))
        return
      }

      console.log()
      console.log(chalk.bold('  ROLE         STATUS   PORT    DIRECTORY'))
      console.log(chalk.dim('  ' + '─'.repeat(66)))

      for (const role of roles) {
        const entry = registry.sessions[role]
        const alive = await pingHealth(entry.port)
        const statusLabel = alive ? chalk.green('● live') : chalk.red('○ dead')
        const dirDisplay = entry.directory.length > 32
          ? '...' + entry.directory.slice(-29)
          : entry.directory

        console.log(
          `  ${chalk.cyan(role.padEnd(12))} ${statusLabel}  ${String(entry.port).padEnd(7)} ${chalk.dim(dirDisplay)}`
        )

        const started = new Date(entry.startedAt).toLocaleString()
        const lastCompacted = entry.lastCompacted
          ? new Date(entry.lastCompacted).toLocaleString()
          : chalk.dim('never')

        console.log(
          `  ${' '.repeat(12)}          started: ${chalk.dim(started)}  compacted: ${lastCompacted}`
        )
        if (entry.sessionId) {
          console.log(`  ${' '.repeat(12)}          session: ${chalk.dim(entry.sessionId)}`)
        }
        console.log()
      }

      const connections = registry.connections
      if (connections.length > 0) {
        console.log(chalk.bold('  CONNECTIONS'))
        console.log(chalk.dim('  ' + '─'.repeat(66)))
        for (const conn of connections) {
          console.log(`  ${chalk.cyan(conn.from)} → ${chalk.cyan(conn.to)}`)
        }
        console.log()
      }
    })
}
