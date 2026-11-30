// ===== Main App Component =====

import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Login, ResetPassword, Setup } from '@/components/layout/Login';
import { useAuth } from '@/lib/auth';
import { MainLayout } from '@/components/layout/Layout';
import { Dashboard } from '@/pages/Dashboard';
import { EmployeesPage } from '@/pages/Employees';
import { ProductsPage } from '@/pages/Products';
import { PurchasesPage } from '@/pages/Purchases';
import { InventoryPage } from '@/pages/Inventory';
import { TransactionsPage } from '@/pages/Transactions';
import { AnalyticsPage } from '@/pages/Analytics';
import { SettingsPage } from '@/pages/Settings';
import { DevicesPage } from '@/pages/Devices';

function App() {
  const { status, error } = useAuth();
  const location = useLocation();
  // Link aus der Mail „Passwort vergessen“: ohne Anmeldung.
  if (location.pathname === '/passwort') return <ResetPassword />;
  if (!status) {
    return (
      <div className="min-h-screen flex items-center justify-center text-kiosk-on-surface-variant">
        {error ?? 'Lade …'}
      </div>
    );
  }
  if (status.setupRequired) return <Setup />;
  if (!status.user) return <Login />;

  return (
    <Routes>
      <Route path="/" element={<MainLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="customers" element={<EmployeesPage />} />
        {/* Alte Adresse (bis 1.5), z. B. aus Lesezeichen */}
        <Route path="employees" element={<RedirectKeepQuery to="/customers" />} />
        <Route path="products" element={<ProductsPage />} />
        <Route path="purchases" element={<PurchasesPage />} />
        <Route path="inventory" element={<InventoryPage />} />
        <Route path="transactions" element={<TransactionsPage />} />
        <Route path="analytics" element={<AnalyticsPage />} />
        <Route path="devices" element={<DevicesPage />} />
        <Route path="settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default App;
function RedirectKeepQuery({ to }: { to: string }) {
  const { search } = useLocation();
  return <Navigate to={to + search} replace />;
}
