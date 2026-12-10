import Host from '@/components/pages/Host';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/_auth/host')({
  component: RouteComponent,
});

function RouteComponent() {
  return <Host />;
}
