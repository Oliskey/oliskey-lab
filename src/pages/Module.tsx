import { Navigate, useParams } from 'react-router-dom';
import { NAV } from '../app/nav';
import { PageHeader } from '../components/ui';
import { Soon } from './Grow';

const PROMISE: Record<string, string> = {
  integrations: 'Connect payments, email, analytics and messaging through each provider’s own secure sign-in.',
  marketing: 'Plan posts, run adverts with an approved budget and see what each enquiry cost.',
  insights: 'Where customers come from, who comes back, and what changed this week — in plain words.',
  digitise: 'Turn notebooks, wall registers and loose spreadsheets into simple forms everyone can use on a phone.',
  automation: 'Let routine work run by itself: instant replies, reminders and follow-ups, each one switched on by you.',
  improve: 'A weekly update: what improved, what slipped, and the next best change — applied only with your approval.',
  coach: 'Short lessons and an AI coach that answers questions about your own business.',
  billing: 'Your plan, invoices and usage, with payment by card or transfer.',
  admin: 'Oliskey staff tools for supporting businesses. Not visible to customers.',
};

export default function Module() {
  const { module } = useParams();
  const item = NAV.find((n) => n.to === `/app/${module}`);
  if (!item || !PROMISE[module!]) return <Navigate to="/app/more" replace />;
  return (
    <div className="enter">
      <PageHeader title={item.label} lead={PROMISE[module!]} />
      <div className="mt-8"><Soon what={item.label} text={PROMISE[module!]} /></div>
    </div>
  );
}
