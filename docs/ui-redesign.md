# Console interface

The chosen direction is a compact professional console, with GitHub and Linear as navigation and density references. The interface prioritizes operational data and direct controls. It uses the installed official shadcn Radix components, Geist typography, neutral surfaces, a restrained blue action color, and shared light/dark tokens.

| Page | Primary workflow |
| --- | --- |
| Overview | Current queue, acknowledged upload totals, recent transfers, runners and destinations |
| Transfers | Browse/select source videos, configure destination, inspect queue and exact file progress |
| Watchers | Search configured watchers, start/stop discovery, add destinations and source rules |
| Metadata | Filter review work, edit approved fields, inspect completeness and provenance |
| Library | Search linked releases, performers and collections; follow exact registered media |
| Workers | Account capacity, repository state, Actions runs, synchronization and guarded removal |
| Connections | Dashboard authorization, destination access and existing custom-group mappings |
| Settings | Server configuration, callbacks and administrator session controls |

The shell provides deep links, browser history, mobile navigation, Ctrl/Cmd+K page navigation, a saved theme preference and a refresh action for mounted data resources. Dense records switch to stacked layouts below desktop widths, keeping controls and identifying fields available without horizontal table scrolling. The audit checks visible table containers as well as document width at phone, tablet and desktop sizes. Motion is limited to short transitions and respects reduced-motion preferences. Totals come from the API; the interface does not generate illustrative activity charts or invented metrics.

The browser audit uses harmless synthetic records, exercises all pages at desktop/mobile sizes and records screenshots under the ignored `.runtime/console-ui` directory. Functional browser fixtures separately cover source selection, metadata snapshots, access consent, account removal, authentication recovery and custom-group conflict recovery.

References: [Linear](https://linear.app/), [GitHub Projects tables](https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/customizing-the-table-layout), [shadcn Radix components](https://ui.shadcn.com/docs/components/radix/sidebar).
