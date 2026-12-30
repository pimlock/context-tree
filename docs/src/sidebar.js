export const sidebar = [
  {
    label: 'Start here',
    items: [
      { label: 'Install and first steps', slug: 'getting-started/installation' },
      { label: 'Context Tree in Chrome', slug: 'getting-started/chrome' },
      { label: 'Core concepts', slug: 'getting-started/concepts' },
      { label: 'Why Context Tree?', slug: 'getting-started/why' },
    ],
  },
  {
    label: 'Use Context Tree',
    items: [
      { label: 'Contexts', slug: 'guides/contexts' },
      { label: 'The tab tree', slug: 'guides/tab-tree' },
      { label: 'Names and notes', slug: 'guides/names-and-notes' },
      { label: 'Groups and containers', slug: 'guides/groups-and-containers' },
      { label: 'Command palette', slug: 'guides/command-palette' },
      { label: 'Your tabs in numbers', slug: 'guides/your-tabs' },
      { label: 'Save your contexts to a file', slug: 'guides/save-to-file' },
    ],
  },
  {
    label: 'Look it up',
    items: [
      { label: 'Settings', slug: 'reference/settings' },
      { label: 'Keyboard shortcuts', slug: 'guides/keyboard-shortcuts' },
      { label: 'Questions and problems', slug: 'help/faq' },
      { label: 'Privacy', slug: 'help/privacy' },
    ],
  },
  {
    label: 'AI agents and the command line',
    collapsed: true,
    items: [
      { label: 'Work with an AI agent', slug: 'integrations/agents' },
      { label: 'The context-tree command', slug: 'integrations/cli-and-read-only' },
      { label: 'Changes and approval', slug: 'integrations/actions' },
      { label: 'Alfred', slug: 'integrations/alfred' },
      { label: 'API for your own tools', slug: 'reference/api' },
      { label: 'The contexts file', slug: 'reference/contexts-file' },
      { label: 'Internal API', slug: 'reference/internal-api' },
    ],
  },
];
