// 命令行用法：
//   node switch.mjs status
//   node switch.mjs switch codex [--dry-run]
//   node switch.mjs test
import { deleteAccount, listModels, readStatus, runSwitch, setAccountKey, syncCodexModels, testAccount } from './lib/switch-core.mjs';

const args = process.argv.slice(2);
const command = args[0] || 'status';

async function main() {
  if (command === 'status') {
    console.log(JSON.stringify(readStatus(), null, 2));
    return;
  }
  if (command === 'set-key') {
    const account = args[1];
    if (!account) throw new Error('用法：<Key> | node switch.mjs set-key <account>（Key 从标准输入读取）');
    if (process.stdin.isTTY) {
      throw new Error('请通过管道输入 Key，例如：Get-Content key.txt | node switch.mjs set-key ttyai');
    }
    const chunks = [];
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) chunks.push(chunk);
    const result = setAccountKey(account, chunks.join(''));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'switch') {
    const account = args[1];
    if (!account) throw new Error('用法：node switch.mjs switch <bailian|codex> [model] [--dry-run]');
    const model = args[2] && !args[2].startsWith('--') ? args[2] : null;
    const result = runSwitch(account, { dryRun: args.includes('--dry-run'), model });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'sync') {
    const result = await syncCodexModels({ dryRun: args.includes('--dry-run') });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'test') {
    console.log(JSON.stringify(await testAccount(args[1] || 'codex'), null, 2));
    return;
  }
  if (command === 'delete') {
    const account = args[1];
    if (!account) throw new Error('用法：node switch.mjs delete <账号 id> [--remove-key]');
    const result = deleteAccount(account, { removeKey: args.includes('--remove-key') });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'models') {
    const account = args[1];
    if (!account) throw new Error('用法：node switch.mjs models <账号 id>');
    console.log(JSON.stringify(await listModels(account), null, 2));
    return;
  }
  console.log('用法：');
  console.log('  node switch.mjs status');
  console.log('  node switch.mjs switch <账号 id> [model] [--dry-run]');
  console.log('  node switch.mjs delete <账号 id> [--remove-key]');
  console.log('  node switch.mjs sync [--dry-run]      从 Codex 网关刷新模型清单');
  console.log('  node switch.mjs test [账号 id]        测试端点连通性');
  console.log('  node switch.mjs models <账号 id>      列出端点可用模型');
  console.log('  <Key> | node switch.mjs set-key <账号 id>   安全写入 API Key');
}

main().catch((error) => {
  console.error(`[${error.code || 'ERROR'}] ${error.message}`);
  if (error.hint) console.error(`提示：${error.hint}`);
  process.exit(1);
});