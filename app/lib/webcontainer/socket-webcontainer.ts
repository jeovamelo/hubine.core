import { io, Socket } from 'socket.io-client';

interface WatchEvent {
  type: 'add_file' | 'change' | 'remove_file' | 'add_dir' | 'remove_dir';
  path: string;
  buffer?: Uint8Array;
}

export class SocketWebContainer {
  private socket: Socket;
  public workdir = '/home/project';
  private eventListeners = new Map<string, Function[]>();

  // Watcher sintético: como o Docker não tem o file-watcher do WebContainer,
  // geramos os eventos localmente sempre que o próprio frontend grava algo.
  private watchCallbacks: Array<(events: WatchEvent[]) => void> = [];
  private knownFiles = new Set<string>();
  private knownDirs = new Set<string>();

  // Espelho local do que já foi gravado, para restaurar a sandbox quando o
  // container é recriado (reconexão, restart do engine, etc.).
  private fileCache = new Map<string, string>();
  private sandboxReady = false;
  private readyWaiters: Array<() => void> = [];

  // Identifica esta aba junto ao engine: reconexões e reloads reaproveitam o
  // mesmo container (com arquivos e dev server intactos) em vez de criar outro.
  private sessionId = this.getSessionId();

  constructor() {
    // Conecta ao Motor de Sandboxes local
    this.socket = io('http://localhost:3001');

    this.socket.on('connect', () => {
      console.log('[SocketWebContainer] Conectado ao servidor');
      this.sandboxReady = false;
      this.socket.emit('init_sandbox', { sessionId: this.sessionId });
    });

    this.socket.on('disconnect', () => {
      this.sandboxReady = false;
    });

    this.socket.on('sandbox_status', (data) => {
      console.log('[SocketWebContainer] Status:', data);

      if (data.status === 'ready') {
        // Container reaproveitado já tem os arquivos — regravar dispararia
        // restarts desnecessários do dev server (vite observa o vite.config)
        const restore = data.reused ? Promise.resolve() : this.replayState();

        restore.finally(() => {
          this.sandboxReady = true;
          this.readyWaiters.splice(0).forEach((resolve) => resolve());
        });
      }
    });

    // O engine avisa quando o dev server dentro do container começa a responder.
    // Só então criamos o preview — antes disso o iframe carregaria uma página morta.
    this.socket.on('preview_ready', (data: { port: number }) => {
      const url = `http://localhost:${data.port}`;
      console.log('[SocketWebContainer] Preview pronto em', url);
      this.emit('port', data.port, 'open', url);
      this.emit('server-ready', data.port, url);
    });

    this.socket.on('sandbox_error', (error) => {
      console.error('[SocketWebContainer] Erro:', error);
    });
  }

  // Gera/recupera o id de sessão desta aba (sessionStorage sobrevive a reloads)
  private getSessionId(): string {
    try {
      let id = sessionStorage.getItem('hubine-sandbox-session');

      if (!id) {
        id = crypto.randomUUID();
        sessionStorage.setItem('hubine-sandbox-session', id);
      }

      return id;
    } catch {
      return Math.random().toString(36).slice(2);
    }
  }

  // Resolve quando a sandbox atual está pronta para receber operações
  private waitReady(): Promise<void> {
    if (this.sandboxReady) {
      return Promise.resolve();
    }

    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  private emitWithAck(event: string, payload: any): Promise<any> {
    return new Promise((resolve) => this.socket.emit(event, payload, resolve));
  }

  // Regrava diretórios e arquivos conhecidos em uma sandbox recém-criada
  private async replayState(): Promise<void> {
    const dirs = [...this.knownDirs].sort((a, b) => a.length - b.length);

    for (const dir of dirs) {
      await this.emitWithAck('fs_mkdir', { path: dir });
    }

    for (const [path, content] of this.fileCache) {
      const response = await this.emitWithAck('fs_write', { path, content });

      if (response?.error) {
        console.error(`[SocketWebContainer] Falha ao restaurar ${path}:`, response.error);
      }
    }

    if (this.fileCache.size > 0) {
      console.log(`[SocketWebContainer] ${this.fileCache.size} arquivo(s) restaurado(s) na sandbox`);
    }
  }

  // Normaliza caminhos emulando o chroot do WebContainer: o workdir é a raiz do
  // filesystem visível — '/vite.config.ts' significa workdir raiz, e '..' nunca
  // sobe além do workdir (ex.: '../../x' vindo de path.relative com chaves antigas).
  private toAbsolute(path: string): string {
    const raw = path === this.workdir || path.startsWith(this.workdir + '/') ? path.slice(this.workdir.length) : path;

    const stack: string[] = [];

    for (const segment of raw.split('/')) {
      if (segment === '' || segment === '.') {
        continue;
      }

      if (segment === '..') {
        stack.pop(); // no topo do workdir, '..' é ignorado (comportamento de chroot)
        continue;
      }

      stack.push(segment);
    }

    return stack.length > 0 ? `${this.workdir}/${stack.join('/')}` : this.workdir;
  }

  private dispatchWatchEvents(events: WatchEvent[]) {
    if (events.length === 0) {
      return;
    }

    this.watchCallbacks.forEach((cb) => cb(events));
  }

  // Registra os diretórios-pai de um caminho, gerando add_dir para os ainda não conhecidos
  private collectParentDirEvents(absPath: string, events: WatchEvent[]) {
    const relative = absPath.startsWith(this.workdir + '/') ? absPath.slice(this.workdir.length + 1) : absPath;
    const parts = relative.split('/');
    let dir = this.workdir;

    for (let i = 0; i < parts.length - 1; i++) {
      dir += '/' + parts[i];

      if (!this.knownDirs.has(dir)) {
        this.knownDirs.add(dir);
        events.push({ type: 'add_dir', path: dir });
      }
    }
  }

  private notifyFileWritten(absPath: string, content: string) {
    const events: WatchEvent[] = [];
    this.collectParentDirEvents(absPath, events);

    const type = this.knownFiles.has(absPath) ? 'change' : 'add_file';
    this.knownFiles.add(absPath);
    events.push({ type, path: absPath, buffer: new TextEncoder().encode(content) });

    this.dispatchWatchEvents(events);
  }

  private notifyDirCreated(absPath: string) {
    const events: WatchEvent[] = [];
    this.collectParentDirEvents(absPath + '/x', events); // truque: trata o próprio path como pai

    if (!this.knownDirs.has(absPath)) {
      this.knownDirs.add(absPath);
      events.push({ type: 'add_dir', path: absPath });
    }

    this.dispatchWatchEvents(events);
  }

  // File System adapter
  public fs = {
    readFile: async (path: string, encoding?: string): Promise<Uint8Array | string> => {
      const absPath = this.toAbsolute(path);
      await this.waitReady();

      const response = await this.emitWithAck('fs_read', { path: absPath });

      if (response.error) {
        // Emula comportamento de "file not found" se necessário
        throw new Error(response.error);
      }

      if (encoding === 'utf-8' || encoding === 'utf8') {
        return response.content;
      }

      // converte pra Uint8Array para bins
      return new TextEncoder().encode(response.content);
    },

    writeFile: async (path: string, content: string | Uint8Array): Promise<void> => {
      const data = typeof content === 'string' ? content : new TextDecoder().decode(content);
      const absPath = this.toAbsolute(path);
      await this.waitReady();

      const response = await this.emitWithAck('fs_write', { path: absPath, content: data });

      if (response.error) {
        throw new Error(response.error);
      }

      // Guarda para restaurar em sandboxes futuras e alimenta a árvore do workbench
      this.fileCache.set(absPath, data);
      this.notifyFileWritten(absPath, data);
    },

    mkdir: async (path: string, _options?: any): Promise<void> => {
      const absPath = this.toAbsolute(path);
      await this.waitReady();

      const response = await this.emitWithAck('fs_mkdir', { path: absPath });

      if (response.error) {
        throw new Error(response.error);
      }

      this.notifyDirCreated(absPath);
    },

    rm: async (path: string, _options?: any): Promise<void> => {
      // Mock vazio ou evento se quisermos deletar no futuro
      console.log(`[FS] rm mock chamado para ${path}`);
      return Promise.resolve();
    },

    readdir: async (path: string, _options?: any): Promise<any[]> => {
      console.log(`[FS] readdir mock chamado para ${path}`);
      return Promise.resolve([]);
    },
  };

  public internal = {
    watchPaths: (_options: any, callback: (events: WatchEvent[]) => void) => {
      this.watchCallbacks.push(callback);

      // Reenvia o estado já conhecido para watchers registrados tardiamente
      const replay: WatchEvent[] = [];
      this.knownDirs.forEach((dir) => replay.push({ type: 'add_dir', path: dir }));

      if (replay.length > 0) {
        callback(replay);
      }

      return {
        close: () => {
          const index = this.watchCallbacks.indexOf(callback);

          if (index !== -1) {
            this.watchCallbacks.splice(index, 1);
          }
        },
      };
    },
  };

  public async spawn(command: string, args: string[] = [], options: any = {}) {
    console.log(`[SocketWebContainer] Spawn chamado: ${command} ${args.join(' ')}`);

    // Sem isso, spawns disparados antes da sandbox existir eram silenciosamente perdidos
    await this.waitReady();

    const processId = Math.random().toString(36).substring(7);
    this.socket.emit('spawn_command', { command, args, processId, env: options.env });

    let onDataCallbacks: Function[] = [];
    let onExitCallbacks: Function[] = [];

    const terminalOutputHandler = (data: string) => {
      onDataCallbacks.forEach(cb => cb(data));
    };
    const terminalExitHandler = (code: number) => {
      onExitCallbacks.forEach(cb => cb(code));
    };

    this.socket.on(`spawn_output_${processId}`, terminalOutputHandler);
    this.socket.on(`spawn_exit_${processId}`, terminalExitHandler);

    return {
      output: {
        pipeTo: async (writableStream: any) => {
          const writer = writableStream.getWriter();
          onDataCallbacks.push((data: string) => writer.write(data));
        },
        tee: () => {
           const stream1 = { pipeTo: async (ws: any) => { onDataCallbacks.push((d: string) => ws.getWriter().write(d)); }, getReader: () => ({ read: async () => new Promise(r => {}) }) };
           const stream2 = { tee: () => [stream1, stream1] };
           return [stream1, stream2];
        }
      },
      input: {
        getWriter: () => ({
          write: async (data: string) => {
            this.socket.emit(`spawn_input_${processId}`, data);
          }
        })
      },
      exit: new Promise((resolve) => {
        onExitCallbacks.push(resolve);
      }),
      kill: () => {
        console.log(`[SocketWebContainer] Process ${processId} killed`);
        this.socket.off(`spawn_output_${processId}`, terminalOutputHandler);
        this.socket.off(`spawn_exit_${processId}`, terminalExitHandler);
      },
      resize: (dim: { cols: number, rows: number }) => {
        // Ignorado por enquanto
      }
    } as any;
  }

  public on(event: string, callback: Function) {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event)?.push(callback);
  }

  public setPreviewScript(script: string) {
    console.log('[SocketWebContainer] setPreviewScript mock chamado');
  }

  private emit(event: string, ...args: any[]) {
    const listeners = this.eventListeners.get(event) || [];
    listeners.forEach(cb => cb(...args));
  }
}
