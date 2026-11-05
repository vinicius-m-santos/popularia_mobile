import { useCallback, useEffect, useRef, useState } from 'react';

import { mergeById, type Page } from '@/lib/pagination';
import { ApiError, NotFoundError } from '@/lib/errors';

type State<T> = {
  /** Consulta a que estes dados pertencem (ver `useAsyncData`). */
  load: (cursor: string | null) => Promise<Page<T>>;
  status: 'loading' | 'success' | 'error';
  items: T[];
  nextCursor: string | null;
  error: Error | null;
  loadingMore: boolean;
  loadMoreError: Error | null;
  isRefreshing: boolean;
  refreshError: Error | null;
};

export type PaginatedData<T> = Omit<State<T>, 'load' | 'nextCursor'> & {
  hasMore: boolean;
  /** Carrega a página seguinte (ignorado se já estiver carregando ou se não houver mais). */
  loadMore: () => void;
  /**
   * Recarrega a partir da primeira página. Se falhar com itens na tela, eles continuam
   * e `refreshError` explica o motivo; sem itens, a lista vai para o estado de erro.
   */
  refresh: () => void;
  /**
   * Atualiza em segundo plano sem acionar loader nem alterar o offset da lista.
   *
   * Recarrega a janela já carregada (todas as páginas obtidas), do início, seguindo os
   * cursores novos. Assim inserções, remoções e mudanças de ordenação são aplicadas na
   * janela inteira, em vez de manter uma cauda antiga ao lado da primeira página nova.
   * Se a janela não couber mais (o servidor chegou ao fim), a lista passa a refletir
   * exatamente o que ainda existe.
   */
  revalidate: () => void;
  /** Acrescenta um item criado pela pessoa, sem duplicar se ele já tiver chegado da API. */
  append: (item: T) => void;
  /** Remove um item localmente depois de uma exclusão confirmada. */
  remove: (id: string) => void;
  /** Atualiza um item já carregado sem refazer a página. */
  update: (id: string, change: (item: T) => T) => void;
};

function initialState<T>(load: State<T>['load']): State<T> {
  return {
    load,
    status: 'loading',
    items: [],
    nextCursor: null,
    error: null,
    loadingMore: false,
    loadMoreError: null,
    isRefreshing: false,
    refreshError: null,
  };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isAccessDenied(error: Error): boolean {
  return error instanceof NotFoundError || (error instanceof ApiError && [401, 403, 404].includes(error.status));
}

/**
 * Lista com paginação por cursor: primeira página, "carregar mais", puxar para atualizar.
 *
 * `load` deve ser estável (useCallback); quando muda (outra aba, outra comuna), a lista
 * recomeça do zero e respostas atrasadas da consulta anterior são descartadas.
 */
export function usePaginatedData<T extends { id: string }>(
  load: (cursor: string | null) => Promise<Page<T>>,
): PaginatedData<T> {
  const [state, setState] = useState<State<T>>(() => initialState(load));
  // Cada carga da primeira página abre uma "geração"; respostas de gerações antigas são ignoradas.
  const generation = useRef(0);
  const loadingMore = useRef(false);
  /** Páginas do servidor que formam os itens atuais; a revalidação recarrega essa janela. */
  const pageCount = useRef(1);
  /** Invalida uma revalidação em andamento quando a consulta ou um refresh assume o controle. */
  const revalidateToken = useRef(0);
  const revalidating = useRef(false);
  /** Busca de página em andamento; a revalidação espera por ela para não descartar a página. */
  const loadMorePromise = useRef<Promise<void> | null>(null);
  const loadMoreToken = useRef(0);
  /** "Carregar mais" pedido durante a revalidação; roda depois, com o cursor novo. */
  const pendingLoadMore = useRef(false);
  const [loadMoreTick, setLoadMoreTick] = useState(0);

  const fetchFirstPage = useCallback(
    (mode: 'initial' | 'refresh') => {
      const current = ++generation.current;
      // A primeira página nova invalida paginação e revalidação que ainda estejam no ar.
      loadMoreToken.current += 1;
      loadingMore.current = false;
      loadMorePromise.current = null;
      revalidateToken.current += 1;
      revalidating.current = false;
      pendingLoadMore.current = false;
      load(null).then(
        (page) => {
          if (current !== generation.current) return;
          pageCount.current = 1;
          setState({
            ...initialState(load),
            status: 'success',
            items: mergeById(page.items),
            nextCursor: page.nextCursor,
          });
        },
        (err: unknown) => {
          if (current !== generation.current) return;
          const error = toError(err);
          setState((prev) =>
            mode !== 'initial' && prev.load === load && prev.status === 'success' && !isAccessDenied(error)
              ? { ...prev, isRefreshing: false, loadingMore: false, refreshError: error }
              : { ...initialState(load), status: 'error', error },
          );
        },
      );
    },
    [load],
  );

  useEffect(() => {
    fetchFirstPage('initial');
    return () => { generation.current += 1; };
  }, [fetchFirstPage]);

  const sameQuery = state.load === load;

  const refresh = useCallback(() => {
    setState((prev) =>
      prev.load === load && prev.items.length > 0
        ? { ...prev, isRefreshing: true, loadingMore: false, refreshError: null }
        : initialState(load),
    );
    fetchFirstPage('refresh');
  }, [fetchFirstPage, load]);

  const revalidate = useCallback(() => {
    if (!sameQuery || state.status !== 'success' || state.isRefreshing || revalidating.current) return;
    const current = generation.current;
    const token = ++revalidateToken.current;
    revalidating.current = true;
    pendingLoadMore.current = false;
    setState((prev) =>
      prev.load === load && prev.status === 'success' ? { ...prev, refreshError: null } : prev,
    );

    void (async () => {
      try {
        // Não começa uma janela nova por cima de uma página que ainda vai ser anexada.
        const inFlight = loadMorePromise.current;
        if (inFlight) await inFlight;
        if (current !== generation.current || token !== revalidateToken.current) return;

        const pagesToLoad = Math.max(1, pageCount.current);
        const pages: T[][] = [];
        let cursor: string | null = null;
        let nextCursor: string | null = null;
        for (let index = 0; index < pagesToLoad; index += 1) {
          const page = await load(cursor);
          if (current !== generation.current || token !== revalidateToken.current) return;
          pages.push(page.items);
          nextCursor = page.nextCursor;
          if (!nextCursor) break;
          cursor = nextCursor;
        }

        const items = mergeById(...pages);
        pageCount.current = pages.length;
        setState((prev) =>
          prev.load === load && prev.status === 'success'
            ? {
                ...prev,
                status: 'success',
                items,
                nextCursor,
                loadingMore: false,
                loadMoreError: null,
                isRefreshing: false,
                refreshError: null,
              }
            : prev,
        );
      } catch (err: unknown) {
        if (current !== generation.current || token !== revalidateToken.current) return;
        const error = toError(err);
        setState((prev) => {
          if (prev.load !== load) return prev;
          // Recusa de acesso não pode conservar conteúdo privado na tela.
          if (isAccessDenied(error)) return { ...initialState(load), status: 'error', error };
          // Revalidação silenciosa: o conteúdo anterior continua válido.
          return { ...prev, isRefreshing: false, loadingMore: false, refreshError: null };
        });
      } finally {
        if (token === revalidateToken.current) {
          revalidating.current = false;
          if (pendingLoadMore.current && current === generation.current) {
            pendingLoadMore.current = false;
            setLoadMoreTick((tick) => tick + 1);
          }
        }
      }
    })();
  }, [load, sameQuery, state.status, state.isRefreshing]);

  const loadMore = useCallback(() => {
    if (!sameQuery || state.status !== 'success' || state.isRefreshing || !state.nextCursor) return;
    // Uma página já em voo será incluída na janela revalidada; não pede outra por cima.
    if (loadingMore.current) return;
    if (revalidating.current) {
      // Espera a janela revalidada para pedir a próxima página com o cursor novo.
      pendingLoadMore.current = true;
      return;
    }
    loadingMore.current = true;
    const current = generation.current;
    const token = ++loadMoreToken.current;
    const cursor = state.nextCursor;
    setState((prev) => ({ ...prev, loadingMore: true, loadMoreError: null }));
    let request: Promise<void>;
    request = load(cursor)
      .then(
        (page) => {
          if (current !== generation.current || token !== loadMoreToken.current) return;
          loadingMore.current = false;
          pageCount.current += 1;
          setState((prev) => ({
            ...prev,
            items: mergeById(prev.items, page.items),
            nextCursor: page.nextCursor,
            loadingMore: false,
          }));
        },
        (err: unknown) => {
          if (current !== generation.current || token !== loadMoreToken.current) return;
          loadingMore.current = false;
          setState((prev) => ({ ...prev, loadingMore: false, loadMoreError: toError(err) }));
        },
      )
      .finally(() => {
        if (loadMorePromise.current === request) loadMorePromise.current = null;
      });
    loadMorePromise.current = request;
  }, [load, sameQuery, state.status, state.isRefreshing, state.nextCursor]);

  // Um pedido feito durante a revalidação só pode rodar depois que os cursores novos chegam.
  const handledLoadMoreTick = useRef(0);
  useEffect(() => {
    if (loadMoreTick === 0 || handledLoadMoreTick.current === loadMoreTick) return;
    handledLoadMoreTick.current = loadMoreTick;
    loadMore();
  }, [loadMore, loadMoreTick]);

  const append = useCallback(
    (item: T) => setState((prev) => (prev.load === load ? { ...prev, items: mergeById(prev.items, [item]) } : prev)),
    [load],
  );

  const remove = useCallback(
    (id: string) => setState((prev) => (prev.load === load ? { ...prev, items: prev.items.filter((item) => item.id !== id) } : prev)),
    [load],
  );

  const update = useCallback(
    (id: string, change: (item: T) => T) => setState((prev) => (prev.load === load ? { ...prev, items: prev.items.map((item) => item.id === id ? change(item) : item) } : prev)),
    [load],
  );

  const view = sameQuery ? state : initialState(load);
  return {
    status: view.status,
    items: view.items,
    error: view.error,
    loadingMore: view.loadingMore,
    loadMoreError: view.loadMoreError,
    isRefreshing: view.isRefreshing,
    refreshError: view.refreshError,
    hasMore: view.nextCursor !== null,
    loadMore,
    refresh,
    revalidate,
    append,
    remove,
    update,
  };
}
