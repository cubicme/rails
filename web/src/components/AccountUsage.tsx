// The account usage of the app sidebar. Only the layout renders it, once for every page, so moving
// between pages keeps the same panel and does not ask the broker again.
import { useAvailability } from '../hooks/useAvailability';
import { useCatalog } from '../hooks/useCatalog';
import { AvailabilityPanel } from './AvailabilityPanel';

export function AccountUsage() {
  const usage = useAvailability();
  // The catalog only names and orders the accounts, so the panel shows without it.
  const { catalog } = useCatalog();
  return (
    <AvailabilityPanel
      availability={usage.availability}
      catalog={catalog}
      error={usage.error}
      onRefresh={usage.refresh}
    />
  );
}
