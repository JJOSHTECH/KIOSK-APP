// ===== Table Component =====

import { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Button } from './Button';

interface Column<T> {
  key: string;
  header: ReactNode;
  render?: (row: T, index: number) => ReactNode;
  className?: string;
  headerClassName?: string;
}

interface TableProps<T> {
  columns: Column<T>[];
  data: T[];
  keyExtractor: (row: T) => string;
  emptyMessage?: string;
  striped?: boolean;
  hoverable?: boolean;
  className?: string;
}

export function Table<T>({
  columns,
  data,
  keyExtractor,
  emptyMessage = 'Keine Daten verfügbar',
  striped = true,
  hoverable = true,
  className
}: TableProps<T>) {
  return (
    <div className={cn('table-container', className)}>
      {data.length === 0 ? (
        <div className="p-12 text-center text-kiosk-on-surface-variant">
          {emptyMessage}
        </div>
      ) : (
        <table className="table" role="table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th
                  key={column.key}
                  className={cn(column.headerClassName)}
                  scope="col"
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((row, rowIndex) => (
              <tr
                key={keyExtractor(row)}
                className={cn(
                  striped && rowIndex % 2 === 1 && 'bg-kiosk-surface-variant/30',
                  hoverable && 'hover:bg-kiosk-surface-variant/50'
                )}
              >
                {columns.map((column) => (
                  <td key={column.key} className={cn(column.className)}>
                    {column.render ? column.render(row, rowIndex) : (row as Record<string, unknown>)[column.key] as ReactNode}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ===== Pagination Component =====

interface PaginationProps {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  showPageSize?: boolean;
  pageSize?: number;
  onPageSizeChange?: (size: number) => void;
}

export function Pagination({
  currentPage,
  totalPages,
  onPageChange,
  showPageSize = false,
  pageSize,
  onPageSizeChange
}: PaginationProps) {
  if (totalPages <= 1) return null;

  const pages = Array.from({ length: totalPages }, (_, i) => i + 1);
  const visiblePages = pages.filter(page => 
    page === 1 || 
    page === totalPages || 
    (page >= currentPage - 1 && page <= currentPage + 1)
  );

  return (
    <nav className="flex items-center justify-between px-4 py-3 border-t border-kiosk-surface-variant" aria-label="Pagination">
      <div className="flex items-center gap-2 text-sm text-kiosk-on-surface-variant">
        <span>Seite {currentPage} von {totalPages}</span>
        {showPageSize && pageSize && onPageSizeChange && (
          <select
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
            className="input py-1 px-2 text-sm w-auto"
            aria-label="Einträge pro Seite"
          >
            <option value={10}>10</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
          </select>
        )}
      </div>
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onPageChange(1)}
          disabled={currentPage === 1}
          aria-label="Erste Seite"
        >
          ««
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onPageChange(currentPage - 1)}
          disabled={currentPage === 1}
          aria-label="Vorherige Seite"
        >
          «
        </Button>
        {visiblePages.map((page, index) => (
          <Button
            key={page}
            variant={page === currentPage ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => onPageChange(page)}
            aria-label={`Seite ${page}`}
            aria-current={page === currentPage ? 'page' : undefined}
            className="min-w-[36px]"
          >
            {index > 0 && visiblePages[index - 1] !== page - 1 && (
              <span className="text-kiosk-on-surface-variant">…</span>
            )}
            {page}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onPageChange(currentPage + 1)}
          disabled={currentPage === totalPages}
          aria-label="Nächste Seite"
        >
          »
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onPageChange(totalPages)}
          disabled={currentPage === totalPages}
          aria-label="Letzte Seite"
        >
          »»
        </Button>
      </div>
    </nav>
  );
}