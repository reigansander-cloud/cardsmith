// The app's data client: the CardSmith Google Sheet behind the same `base44.*`
// calls the screens were written against (see ./compat.js and sheet/Code.gs).
import { createSheetCompat } from './compat';
import { appUrl } from '@/lib/appUrl';
import { SHEET_URL, SHEET_KEY } from '@/config';
import { toast } from '@/components/ui/use-toast';

export const base44 = createSheetCompat({
  url: SHEET_URL,
  key: SHEET_KEY,
  appUrl,
  onSaveError: (message) => toast({ title: 'Not saved yet', description: message, variant: 'destructive' }),
  onSaveRecovered: () => toast({ title: 'All changes saved' }),
});

// Try to send anything still waiting when the page is being closed.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => { base44.flush(); });
  window.addEventListener('beforeunload', (e) => {
    if (base44.unsavedCount() > 0) { base44.flush(); e.preventDefault(); e.returnValue = ''; }
  });
}
