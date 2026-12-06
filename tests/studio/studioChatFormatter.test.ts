import { describe, expect, it } from 'vitest';
import {
  classifyStudioTool,
  formatStudioTaskType,
  productionStatusLabel,
  studioTaskCounts,
  groupStudioChatTurns,
  summarizeActionSteps,
} from '../../src/components/studio/studioChatFormatter';
import { studioBudgetUnits } from '../../src/components/studio/studioVideoBudget';
import type { StudioEntry, StudioProductionTask } from '../../src/types/studio';

describe('studioChatFormatter', () => {
  it('keeps an audio receipt on its originating reply as the next turn streams', () => {
    const entries: StudioEntry[] = [
      { uuid: 'u1', type: 'user', content: [{ type: 'text', text: '请配乐' }] },
      { uuid: 'a1', type: 'assistant', content: [{ type: 'tool_use', name: 'mcp__arcreel__propose_audio_generation', audioReceiptId: 'order' }] },
      { uuid: 'u2', type: 'user', content: [{ type: 'text', text: '请再加旁白' }] },
    ];
    for (const draft of [undefined, { content: [{ type: 'thinking', text: '查看镜头' }] }]) {
      const turns = groupStudioChatTurns(entries, draft, true);
      expect(turns[1]).toMatchObject({ key: 'answer:u1', audioReceiptIds: ['order'] });
      expect(turns[3]).toMatchObject({ key: 'answer:u2', isActivelyWorking: true });
      expect(turns[3]).not.toHaveProperty('audioReceiptIds');
    }
  });

  it('hides internal harness tools and translates creative tools into concise Chinese labels', () => {
    expect(classifyStudioTool('ToolSearch')).toEqual({ kind: 'hidden', label: '' });
    expect(classifyStudioTool('TodoWrite')).toEqual({ kind: 'hidden', label: '' });
    expect(classifyStudioTool('AskUserQuestion')).toEqual({ kind: 'hidden', label: '' });

    expect(classifyStudioTool('Read')).toEqual({ kind: 'plumbing', label: '读取项目文件' });
    expect(classifyStudioTool('mcp__arcreel__get_generation_batch')).toEqual({
      kind: 'plumbing',
      label: '同步生成进度',
    });

    expect(classifyStudioTool('mcp__arcreel__generate_videos', 'E1S01, E1S02')).toEqual({
      kind: 'action',
      label: '提交生成镜头视频（E1S01, E1S02）',
    });
    expect(classifyStudioTool('mcp__arcreel__create_character', '林晚')).toEqual({
      kind: 'action',
      label: '创建角色「林晚」',
    });
    expect(classifyStudioTool('Task', 'create-episode-script')).toEqual({
      kind: 'action',
      label: '编写分镜与视频提示词',
    });
  });

  it('keeps a response stable while its reasoning and text draft become the authoritative reply', () => {
    const entries: StudioEntry[] = [{ uuid: 'user-1', type: 'user', content: [{ type: 'text', text: '继续' }] }];
    const draft = { content: [{ type: 'thinking', text: '读取剧本' }, { type: 'text', text: '已读取' }] };
    const preview = groupStudioChatTurns(entries, draft, true)[1];
    const final = groupStudioChatTurns([...entries, { uuid: 'assistant-1', type: 'assistant', content: draft.content }], null, false)[1];
    expect(preview).toMatchObject({ key: final.key, isActivelyWorking: true, thinkingActive: false, thinking: ['读取剧本'],
      blocks: [{ type: 'text', text: '已读取', isDraft: true }] });
    expect(final).toMatchObject({ isActivelyWorking: false, thinking: ['读取剧本'], blocks: [{ type: 'text', text: '已读取' }] });
  });

  it('filters stream-cutoff retry prompts and drops truncated partial assistant text before retry', () => {
    const entries: StudioEntry[] = [
      {
        uuid: 'user-abc123',
        type: 'user',
        content: [{ type: 'text', text: '系统上下文\n本轮制作要求：\n帮我生成第一集全部视频' }],
      },
      {
        uuid: 'asst-partial-1',
        type: 'assistant',
        content: [{ type: 'text', text: '好的，我现在开始准备第' }],
      },
      {
        uuid: 'cli-retry-1',
        type: 'user',
        content: [
          {
            type: 'text',
            text: 'Your response above was cut off mid-stream and only your next message is delivered. Write the complete response again from the start — no apology, no mention of the cut-off.',
          },
        ],
      },
      {
        uuid: 'asst-partial-2',
        type: 'assistant',
        content: [{ type: 'text', text: '好的，我现在开始准备第一集的' }],
      },
      {
        uuid: 'cli-retry-2',
        type: 'user',
        content: [
          {
            type: 'text',
            text: 'Your response above was cut off mid-stream and only your next message is delivered. Write the complete response again from the start — no apology, no mention of the cut-off.',
          },
        ],
      },
      {
        uuid: 'asst-tool-search',
        type: 'assistant',
        content: [{ type: 'tool_use', name: 'ToolSearch' }],
      },
      {
        uuid: 'asst-poll',
        type: 'assistant',
        content: [{ type: 'tool_use', name: 'mcp__arcreel__get_project' }],
      },
      {
        uuid: 'asst-gen',
        type: 'assistant',
        content: [{ type: 'tool_use', name: 'mcp__arcreel__generate_videos', detail: 'E1S01 等 4 项' }],
      },
      {
        uuid: 'asst-final',
        type: 'assistant',
        content: [{ type: 'text', text: '已为你提交 4 个镜头的视频生成任务。' }],
      },
    ];

    const turns = groupStudioChatTurns(entries, null, false);
    expect(turns).toHaveLength(2);

    expect(turns[0]).toMatchObject({
      kind: 'user',
      uuid: 'user-abc123',
      rewritable: true,
      isQuestionAnswer: false,
      texts: ['帮我生成第一集全部视频'],
    });

    expect(turns[1]).toMatchObject({
      kind: 'assistant',
      actionSteps: [{ label: '提交生成镜头视频（E1S01 等 4 项）', count: 1 }],
      blocks: [{ type: 'text', text: '已为你提交 4 个镜头的视频生成任务。', isError: false }],
    });
  });

  it('merges consecutive identical action steps, renders question answers without rewrite, and shows plumbing hint while running', () => {
    const entries: StudioEntry[] = [
      {
        uuid: 'qa-1',
        type: 'user',
        subtype: 'question_answer',
        rewritable: false,
        content: [{ type: 'text', text: '已确认：写实电影感' }],
      },
      {
        uuid: 'asst-1',
        type: 'assistant',
        content: [
          { type: 'tool_use', name: 'mcp__arcreel__generate_storyboards' },
          { type: 'tool_use', name: 'mcp__arcreel__generate_storyboards' },
          { type: 'tool_use', name: 'mcp__arcreel__generate_videos' },
        ],
      },
    ];

    const completed = groupStudioChatTurns(entries, null, false);
    expect(completed).toHaveLength(2);
    expect(completed[0]).toMatchObject({
      kind: 'user',
      isQuestionAnswer: true,
      rewritable: false,
      texts: ['已确认：写实电影感'],
    });
    if (completed[1].kind === 'assistant') {
      expect(completed[1].actionSteps).toHaveLength(2);
      expect(completed[1].actionSteps[0]).toMatchObject({ label: '生成分镜画面', count: 2 });
      expect(summarizeActionSteps(completed[1].actionSteps)).toBe('生成分镜画面 ×2 → 提交生成镜头视频');
    }

    const runningOnlyPlumbing = groupStudioChatTurns(
      [
        { uuid: 'user-1', type: 'user', rewritable: true, content: [{ type: 'text', text: '检查进度' }] },
        { uuid: 'asst-read', type: 'assistant', content: [{ type: 'tool_use', name: 'mcp__arcreel__get_workflow_status' }] },
      ],
      null,
      true,
    );
    expect(runningOnlyPlumbing).toHaveLength(2);
    expect(runningOnlyPlumbing[1]).toMatchObject({
      kind: 'assistant',
      actionSteps: [],
      plumbingHint: '检查制作阶段',
      isActivelyWorking: true,
    });
  });

  it('formats task types into concise Chinese labels', () => {
    expect(formatStudioTaskType('reference_video')).toBe('参考视频');
    expect(formatStudioTaskType('storyboard')).toBe('分镜图');
    expect(formatStudioTaskType('character')).toBe('角色图');
    expect(formatStudioTaskType('timeline_render')).toBe('成片导出');
  });
});

describe('分镜费用与制作进度', () => {
  it('两个视图使用相同的当前任务和等待原因', () => {
    const tasks: StudioProductionTask[] = ['succeeded','succeeded','succeeded','failed'].map((status, i) =>
      ({task_id: `attempt-${i}`, task_type:'video', status, resource_id:`S${i}`}));
    expect(studioTaskCounts(tasks)).toEqual({active:[], completed:3, total:4, showVideoLabel:false});
    expect(studioTaskCounts([...tasks, {...tasks[0], task_type:'storyboard'}])).toEqual({
      active:[], completed:3, total:4, showVideoLabel:true,
    });
    const original = {...tasks[3], wait_reason: 'check_original_order'};
    expect(productionStatusLabel(original)).toBe('需核对原单');
    const queued = { ...original, status: 'queued', wait_reason: 'accepted', queue_position: 2 };
    expect(productionStatusLabel(queued)).toBe('平台排队中 · 第 2 位');
    expect(productionStatusLabel({ ...queued, wait_reason: 'media_capacity_busy' })).toBe('本机等待平台空位');
    expect(productionStatusLabel({ ...queued, queue_position: undefined })).toBe('正在生成');
    expect(productionStatusLabel({ ...queued, status: 'succeeded' })).toBe('已完成');
    expect(productionStatusLabel({...original, status:'queued'})).toBe('正在核对原单');
    expect(productionStatusLabel({...original, status:'cancelled', wait_reason:'media_capacity_busy'})).toBe('已取消');
    expect(productionStatusLabel({...queued, status:'failed'})).toBe('失败');
    expect(productionStatusLabel({...original, wait_reason:'original_video_recoverable'})).toBe('可取回原视频');
    expect(productionStatusLabel({...original, status:'queued', wait_reason:'confirmation_required', video_budget:{code:'media_bounded_quote_required'}}))
      .toBe('需授权此镜按实结算');
  });

  it('按平台的额度换算精确存储，不能向上取整、超出精度或吞掉总上限', () => {
    expect(studioBudgetUnits('0.120002', 500000)).toBe(60001);
    expect(studioBudgetUnits('0.120001', 500000)).toBeNull();
    expect(studioBudgetUnits('450', null)).toBe(450);
    expect(studioBudgetUnits('0.50', undefined)).toBeNull();
    expect(studioBudgetUnits('-5', 500000)).toBeNull();
    expect(studioBudgetUnits('1e2', 500000)).toBeNull();
    expect(studioBudgetUnits('9007199254740992', 1)).toBeNull();
  });
});
