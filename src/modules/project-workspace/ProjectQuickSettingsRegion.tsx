import { memo } from 'react';

import { QuickSettingsPanel } from '@/modules/quick-settings-panel';

/** Rendered by ProjectWorkspaceShell to place the quick-settings-panel module's drawer in the workspace row. */
function ProjectQuickSettingsRegion() {
  return <QuickSettingsPanel />;
}

export default memo(ProjectQuickSettingsRegion);
