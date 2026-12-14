# 票 #41 打包前置侦查：用真实 Qwen3 tokenizer 精确计量训练序列长度（用后即弃，不入库）
import json
import os

from tokenizers import Tokenizer

base = os.path.dirname(os.path.abspath(__file__))
tok = Tokenizer.from_file(os.path.join(os.environ['TEMP'] if os.name == 'nt' else '/tmp', 'qwen3_tokenizer.json'))

TRAIN = os.path.join(base, '..', 'training', 'out', 'distill')


def render_len(sample):
    # 近似 LF qwen3 模板渲染后的完整训练序列：system(含 tools) + 各消息 + 生成头
    parts = []
    msgs = sample['messages']
    sys_content = msgs[0]['content'] if msgs and msgs[0]['role'] == 'system' else ''
    tools_json = json.dumps(sample['tools'], ensure_ascii=False)
    parts.append(f"<|im_start|>system\n{sys_content}\n\n# Tools\n\nYou may call one or more functions to assist with the user query.\n\n<tools>{tools_json}</tools><|im_end|>\n")
    for m in msgs[1:]:
        if m['role'] == 'tool':
            parts.append(f"<|im_start|>user\n<tool_response>\n{m['content']}\n</tool_response><|im_end|>\n")
        else:
            tc = ''
            if m.get('tool_calls'):
                tc = '\n'.join('<tool_call>\n' + json.dumps({'name': t['function']['name'], 'arguments': json.loads(t['function']['arguments'])}, ensure_ascii=False) + '\n</tool_call>' for t in m['tool_calls'])
            extra = ('\n' + tc) if tc else ''
            parts.append(f"<|im_start|>{m['role']}\n{m['content']}{extra}<|im_end|>\n")
    parts.append('<|im_start|>assistant\n')
    return len(tok.encode(''.join(parts)).ids)


for f in ['train.jsonl', 'heldout.jsonl', 'anchors.jsonl']:
    lens, total = [], 0
    path = os.path.normpath(os.path.join(TRAIN, f))
    with open(path, encoding='utf-8') as fh:
        for line in fh:
            if not line.strip():
                continue
            n = render_len(json.loads(line))
            lens.append(n)
            total += n
    lens.sort()
    q = lambda p: lens[min(len(lens) - 1, int(p * len(lens)))]
    print(f"{f}: n={len(lens)} mean={total // len(lens)} p50={q(0.5)} p90={q(0.9)} p95={q(0.95)} p99={q(0.99)} max={lens[-1]} | totalTokens={total:,}")
