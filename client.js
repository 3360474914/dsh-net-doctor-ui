window.__ModuleLoader__.load({
  id: 'dsh-net-doctor-ui',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function Panel(props) {
      const inputActions = props.inputActions;
      const [value, setValue] = React.useState('');
      const [busy, setBusy] = React.useState(false);

      const run = () => {
        const target = value.trim();
        if (!target || busy || !inputActions) return;
        setBusy(true);
        try {
          // 复用服务端的 /netd 命令：填进输入框并提交，结果以正常对话消息返回
          inputActions.setDraft(`/netd ${target}`);
          inputActions.submit();
          setValue('');
        } finally {
          setTimeout(() => setBusy(false), 600);
        }
      };

      const box = {
        border: '1px solid var(--dsh-border, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        borderRadius: 6,
        fontSize: 12,
        fontFamily: 'inherit',
      };

      return h(
        'div',
        { style: { display: 'flex', gap: 8, alignItems: 'center', padding: '4px 2px', flexWrap: 'wrap' } },
        h('span', { style: { opacity: 0.65, fontSize: 12 } }, '网络诊断'),
        h('input', {
          value,
          placeholder: '输入域名，如 github.com',
          onChange: (e) => setValue(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') run(); },
          'aria-label': '要诊断的域名或网址',
          style: { ...box, flex: '0 0 200px', padding: '4px 8px' },
        }),
        h('button', {
          type: 'button',
          onClick: run,
          disabled: busy || !value.trim(),
          style: { ...box, padding: '4px 10px', cursor: busy ? 'default' : 'pointer', opacity: busy || !value.trim() ? 0.55 : 1 },
        }, busy ? '诊断中…' : '开始诊断'),
        h('span', { style: { opacity: 0.45, fontSize: 11 } }, '也可直接输入 /netd 域名')
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'net-doctor', order: 20 }, Panel),
        );
      },
    };
  },
});