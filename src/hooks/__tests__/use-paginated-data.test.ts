import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { mergeById, type Page } from '@/lib/pagination';
import { ApiError } from '@/lib/errors';

import { usePaginatedData, type PaginatedData } from '../use-paginated-data';

type Item = { id: string };
type Loader = (cursor: string | null) => Promise<Page<Item>>;
const items = (...ids: string[]): Item[] => ids.map((id) => ({ id }));

/** Promessa controlada pelo teste, para simular respostas fora de ordem. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('mergeById', () => {
  it('junta listas sem repetir IDs, mantendo a primeira ocorrência', () => {
    expect(mergeById(items('a', 'b'), items('b', 'c'), items('a'))).toEqual(items('a', 'b', 'c'));
  });
});

describe('usePaginatedData', () => {
  it('descarta conteúdo em cache quando a participação privada é revogada', async () => {
    const load = jest.fn<Loader>()
      .mockResolvedValueOnce({ items: items('privado'), nextCursor: null })
      .mockRejectedValueOnce(new ApiError(403, '/errors/comuna-private', 'Privada'));
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.items).toEqual(items('privado')));
    await act(() => result.current.refresh());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.items).toEqual([]);
  });
  it('carrega a primeira página e as seguintes pelo cursor, sem duplicar itens', async () => {
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> =>
      cursor === null ? { items: items('a', 'b'), nextCursor: 'b' } : { items: items('b', 'c'), nextCursor: null },
    );
    const { result } = await renderHook(() => usePaginatedData(load));

    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.items).toEqual(items('a', 'b'));
    expect(result.current.hasMore).toBe(true);

    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.hasMore).toBe(false));

    expect(result.current.items).toEqual(items('a', 'b', 'c'));
    expect(load).toHaveBeenLastCalledWith('b');
  });

  it('ignora "carregar mais" repetido enquanto a página seguinte não chega', async () => {
    const next = deferred<Page<Item>>();
    const load = jest.fn((cursor: string | null) =>
      cursor === null ? Promise.resolve({ items: items('a'), nextCursor: 'a' }) : next.promise,
    );
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(() => {
      result.current.loadMore();
      result.current.loadMore();
    });
    await act(() => result.current.loadMore());

    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve({ items: items('b'), nextCursor: null }));
    expect(result.current.items).toEqual(items('a', 'b'));
  });

  it('falha ao carregar mais: mantém os itens e permite tentar de novo', async () => {
    let fail = true;
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> => {
      if (cursor === null) return { items: items('a'), nextCursor: 'a' };
      if (fail) throw new Error('offline');
      return { items: items('b'), nextCursor: null };
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.loadMoreError).not.toBeNull());
    expect(result.current.items).toEqual(items('a'));

    fail = false;
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toEqual(items('a', 'b')));
    expect(result.current.loadMoreError).toBeNull();
  });

  it('falha ao atualizar com itens na tela: não apaga o conteúdo', async () => {
    let fail = false;
    const load = jest.fn(async (): Promise<Page<Item>> => {
      if (fail) throw new Error('offline');
      return { items: items('a', 'b'), nextCursor: null };
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    fail = true;
    await act(() => result.current.refresh());
    await waitFor(() => expect(result.current.refreshError).not.toBeNull());

    expect(result.current.status).toBe('success');
    expect(result.current.items).toEqual(items('a', 'b'));
    expect(result.current.isRefreshing).toBe(false);
  });

  it('atualizar substitui a lista pela primeira página nova', async () => {
    let version = 1;
    const load = jest.fn(async (): Promise<Page<Item>> =>
      version === 1 ? { items: items('a'), nextCursor: null } : { items: items('novo', 'a'), nextCursor: null },
    );
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    version = 2;
    await act(() => result.current.refresh());
    await waitFor(() => expect(result.current.items).toEqual(items('novo', 'a')));
  });

  it('revalida depois de três páginas sem truncar os itens já carregados', async () => {
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> => {
      if (cursor === null) return { items: items('a', 'b'), nextCursor: 'b' };
      if (cursor === 'b') return { items: items('c', 'd'), nextCursor: 'd' };
      if (cursor === 'd') return { items: items('e', 'f'), nextCursor: null };
      throw new Error(`cursor inesperado: ${cursor}`);
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(6));
    expect(result.current.hasMore).toBe(false);
    expect(load).toHaveBeenCalledTimes(3);

    await act(() => result.current.revalidate());

    await waitFor(() => expect(load).toHaveBeenCalledTimes(6));
    expect(result.current.items).toEqual(items('a', 'b', 'c', 'd', 'e', 'f'));
    expect(result.current.hasMore).toBe(false);
    expect(result.current.status).toBe('success');
  });

  it('revalida aplicando remoções e inserções sem manter a cauda antiga', async () => {
    let order = ['a', 'b', 'c', 'd', 'e', 'f'];
    const pageSize = 2;
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> => {
      const start = cursor ? order.indexOf(cursor) + 1 : 0;
      const slice = order.slice(start, start + pageSize);
      const nextCursor = start + pageSize < order.length ? slice[slice.length - 1] : null;
      return { items: slice.map((id) => ({ id })), nextCursor };
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(6));

    // 'b' e 'c' saíram e 'novo' entrou no topo; as páginas seguintes andaram.
    order = ['novo', 'a', 'd', 'e', 'f'];
    await act(() => result.current.revalidate());

    await waitFor(() => expect(result.current.items).toEqual(items('novo', 'a', 'd', 'e', 'f')));
    expect(result.current.items.some((item) => item.id === 'b' || item.id === 'c')).toBe(false);
    expect(result.current.hasMore).toBe(false);
  });

  it('revalida com ordenação diferente trocando a janela inteira, sem duplicar', async () => {
    let order = ['a', 'b', 'c', 'd', 'e', 'f'];
    const pageSize = 2;
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> => {
      const start = cursor ? order.indexOf(cursor) + 1 : 0;
      const slice = order.slice(start, start + pageSize);
      const nextCursor = start + pageSize < order.length ? slice[slice.length - 1] : null;
      return { items: slice.map((id) => ({ id })), nextCursor };
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(6));

    order = ['f', 'e', 'd', 'c', 'b', 'a'];
    await act(() => result.current.revalidate());

    await waitFor(() => expect(result.current.items).toEqual(items('f', 'e', 'd', 'c', 'b', 'a')));
    expect(new Set(result.current.items.map((item) => item.id)).size).toBe(6);
  });

  it('falha na revalidação de três páginas mantém todas as páginas', async () => {
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> => {
      if (cursor === null) return { items: items('a', 'b'), nextCursor: 'b' };
      if (cursor === 'b') return { items: items('c', 'd'), nextCursor: 'd' };
      if (cursor === 'd') return { items: items('e', 'f'), nextCursor: null };
      throw new Error(`cursor inesperado: ${cursor}`);
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(6));

    const failing = deferred<Page<Item>>();
    load.mockImplementationOnce(() => failing.promise);
    await act(() => result.current.revalidate());
    await act(async () => { failing.reject(new Error('offline')); });

    expect(result.current.status).toBe('success');
    expect(result.current.items).toEqual(items('a', 'b', 'c', 'd', 'e', 'f'));
    expect(result.current.refreshError).toBeNull();
    expect(result.current.isRefreshing).toBe(false);
  });

  it('revalidação espera o loadMore em andamento e mantém a página pedida', async () => {
    const second = deferred<Page<Item>>();
    const load = jest.fn((cursor: string | null): Promise<Page<Item>> => {
      if (cursor === null) return Promise.resolve({ items: items('a'), nextCursor: 'a' });
      return second.promise;
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(() => result.current.loadMore());
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => result.current.revalidate());
    // A revalidação ainda não começou: espera a página em voo terminar.
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => { second.resolve({ items: items('b'), nextCursor: null }); });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(result.current.items).toEqual(items('a', 'b')));
    expect(result.current.hasMore).toBe(false);
  });

  it('loadMore pedido durante a revalidação usa o cursor novo', async () => {
    const refreshed = deferred<Page<Item>>();
    const next = deferred<Page<Item>>();
    let phase: 'initial' | 'refreshed' = 'initial';
    const load = jest.fn((cursor: string | null): Promise<Page<Item>> => {
      if (cursor === null) {
        return phase === 'initial'
          ? Promise.resolve({ items: items('a'), nextCursor: 'antigo' })
          : refreshed.promise;
      }
      if (cursor === 'novo') return next.promise;
      throw new Error(`cursor inesperado: ${cursor}`);
    });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.hasMore).toBe(true);

    phase = 'refreshed';
    await act(() => result.current.revalidate());
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => result.current.loadMore());
    // Não pode pedir a página com o cursor antigo enquanto a janela é revalidada.
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => { refreshed.resolve({ items: items('a'), nextCursor: 'novo' }); });
    await waitFor(() => expect(load).toHaveBeenLastCalledWith('novo'));
    expect(load).not.toHaveBeenCalledWith('antigo');

    await act(async () => { next.resolve({ items: items('b'), nextCursor: null }); });
    await waitFor(() => expect(result.current.items).toEqual(items('a', 'b')));
  });

  it('refresh durante a revalidação descarta a janela antiga em vez de misturar', async () => {
    const staleFirst = deferred<Page<Item>>();
    const load = jest.fn<Loader>()
      .mockResolvedValueOnce({ items: items('a'), nextCursor: 'a' })
      .mockResolvedValueOnce({ items: items('b'), nextCursor: null })
      .mockReturnValueOnce(staleFirst.promise)
      .mockResolvedValueOnce({ items: items('novo'), nextCursor: null });
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.items).toEqual(items('a', 'b')));

    await act(() => result.current.revalidate());
    expect(load).toHaveBeenCalledTimes(3);
    await act(() => result.current.refresh());
    await waitFor(() => expect(result.current.items).toEqual(items('novo')));

    await act(async () => { staleFirst.resolve({ items: items('a'), nextCursor: 'a' }); });
    expect(result.current.items).toEqual(items('novo'));
    expect(result.current.hasMore).toBe(false);
  });

  it('revalida uma lista vazia em segundo plano sem exibir loader', async () => {
    const next = deferred<Page<Item>>();
    const load = jest.fn<Loader>()
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockImplementationOnce(() => next.promise);
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(() => result.current.revalidate());
    expect(result.current.status).toBe('success');
    expect(result.current.items).toEqual([]);
    expect(result.current.isRefreshing).toBe(false);

    await act(async () => next.resolve({ items: items('novo'), nextCursor: null }));
    expect(result.current.items).toEqual(items('novo'));
  });

  it('mantém conteúdo e layout quando a revalidação silenciosa falha', async () => {
    const next = deferred<Page<Item>>();
    const load = jest.fn<Loader>()
      .mockResolvedValueOnce({ items: items('a'), nextCursor: null })
      .mockImplementationOnce(() => next.promise);
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.items).toEqual(items('a')));

    await act(() => result.current.revalidate());
    await act(async () => next.reject(new Error('offline')));
    expect(result.current.status).toBe('success');
    expect(result.current.items).toEqual(items('a'));
    expect(result.current.refreshError).toBeNull();
    expect(result.current.isRefreshing).toBe(false);
  });

  it('descarta a resposta atrasada de uma consulta anterior (troca de aba)', async () => {
    const slow = deferred<Page<Item>>();
    const loadA = jest.fn(() => slow.promise);
    const loadB = jest.fn(async () => ({ items: items('b1'), nextCursor: null }));
    const { result, rerender } = await renderHook<PaginatedData<Item>, { load: Loader }>(
      ({ load }) => usePaginatedData(load),
      { initialProps: { load: loadA } },
    );

    await rerender({ load: loadB });
    await waitFor(() => expect(result.current.items).toEqual(items('b1')));

    await act(async () => slow.resolve({ items: items('a1'), nextCursor: null }));
    expect(result.current.items).toEqual(items('b1'));
  });

  it('append acrescenta um item criado sem duplicar se ele chegar depois pela API', async () => {
    const load = jest.fn(async (cursor: string | null): Promise<Page<Item>> =>
      cursor === null ? { items: items('a'), nextCursor: 'a' } : { items: items('meu'), nextCursor: null },
    );
    const { result } = await renderHook(() => usePaginatedData(load));
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(() => result.current.append({ id: 'meu' }));
    await act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.hasMore).toBe(false));

    expect(result.current.items).toEqual(items('a', 'meu'));
  });

  it('erro na primeira página vai para o estado de erro', async () => {
    const load = jest.fn(async (): Promise<Page<Item>> => {
      throw new Error('offline');
    });
    const { result } = await renderHook(() => usePaginatedData(load));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.items).toEqual([]);
  });
});
