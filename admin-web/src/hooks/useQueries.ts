import type { CardArrow } from '@/types';
import type { TabletTexts } from '@/types';
// ===== React Query Hooks =====

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

// ===== Dashboard =====
export function useDashboardStats() {
  return useQuery({
    queryKey: ['dashboardStats'],
    queryFn: api.getDashboardStats,
    refetchInterval: 30000, // 30 seconds
  });
}

// ===== Employees =====
export function useEmployees(params?: { since?: number; limit?: number; offset?: number }) {
  return useQuery({
    queryKey: ['employees', params],
    queryFn: () => api.getEmployees(params),
  });
}


export function useCardConflicts() {
  return useQuery({ queryKey: ['cardConflicts'], queryFn: () => api.getCardConflicts() });
}

export function useResolveCardConflict() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.resolveCardConflict(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['cardConflicts'] }),
  });
}

export function useCreateEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { uid: string; name: string; email?: string; balanceCents?: number }) => api.createEmployee(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

export function useUpdateEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<{ name: string; uid: string; email: string }> }) =>
      api.updateEmployee(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

export function useDeleteEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteEmployee(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['employees'] });
    },
  });
}

export function useTopupEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    // clientId kommt vom Aufrufer: bleibt bei erneutem Abschicken nach einem Fehler gleich
    mutationFn: ({ id, amountCents, clientId }: { id: number; amountCents: number; clientId: string }) =>
      api.topupEmployee(id, amountCents, clientId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['employees'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardStats'] });
    },
  });
}

// ===== Products =====
export function useProducts(params?: { since?: number; limit?: number; offset?: number }) {
  return useQuery({
    queryKey: ['products', params],
    queryFn: () => api.getProducts(params),
  });
}

export function useCreateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: Parameters<typeof api.createProduct>[0]) => api.createProduct(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}

export function useUpdateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Parameters<typeof api.updateProduct>[1] }) =>
      api.updateProduct(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}

export function useDeleteProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteProduct(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}

// ===== Transactions =====
export function useTransactions(params?: {
  employee_id?: number;
  employee_uid?: string;
  start?: number;
  end?: number;
  limit?: number;
  offset?: number;
}) {
  return useQuery({
    queryKey: ['transactions', params],
    queryFn: () => api.getTransactions(params),
  });
}


// ===== Devices =====
export function useDevices() {
  return useQuery({
    queryKey: ['devices'],
    queryFn: api.getDevices,
    refetchInterval: 60000, // 1 minute
  });
}

export function useCreateDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.createDevice(name),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['devices'] }),
  });
}

export function useUpdateDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: { name?: string; isActive?: boolean; cardArrow?: CardArrow } }) =>
      api.updateDevice(id, data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['devices'] }),
  });
}

// ===== Texte am Tablet =====
export function useTabletTexts() {
  return useQuery({ queryKey: ['tabletTexts'], queryFn: api.getTabletTexts });
}

export function useUpdateTabletTexts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: TabletTexts) => api.updateTabletTexts(data),
    onSuccess: (data) => queryClient.setQueryData(['tabletTexts'], data),
  });
}

// ===== Sync Logs =====
export function useSyncLogs(params?: { device_id?: number; limit?: number; offset?: number }) {
  return useQuery({
    queryKey: ['syncLogs', params],
    queryFn: () => api.getSyncLogs(params),
    refetchInterval: 30000,
  });
}