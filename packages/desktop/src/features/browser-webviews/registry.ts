export interface BrowserWorkspaceScope {
  serverId: string;
  workspaceId: string;
}

export interface BrowserWorkspaceRegistration extends BrowserWorkspaceScope {
  browserId: string;
}

export interface BrowserWebContentsRegistration {
  browserId: string;
  hostWebContentsId: number;
}

export class PaseoBrowserWebviewRegistry {
  private readonly registrationsByWebContentsId = new Map<number, BrowserWebContentsRegistration>();
  private readonly webContentsIdsByHostAndBrowserId = new Map<string, number>();
  private readonly scopesByBrowserId = new Map<string, BrowserWorkspaceScope>();
  private readonly activeBrowserIdsByHostWindow = new Map<number, Map<string, string>>();

  public registerWebContents(input: {
    webContentsId: number;
    browserId: string;
    hostWebContentsId: number;
  }): void {
    const hostBrowserKey = this.hostBrowserKey(input.hostWebContentsId, input.browserId);
    const replacedWebContentsId = this.webContentsIdsByHostAndBrowserId.get(hostBrowserKey);
    const existingRegistration = this.registrationsByWebContentsId.get(input.webContentsId);
    if (
      replacedWebContentsId === input.webContentsId &&
      existingRegistration?.browserId === input.browserId &&
      existingRegistration.hostWebContentsId === input.hostWebContentsId
    ) {
      return;
    }
    if (replacedWebContentsId !== undefined && replacedWebContentsId !== input.webContentsId) {
      this.removeWebContents(replacedWebContentsId, { preserveActiveBrowser: true });
    }
    if (this.registrationsByWebContentsId.has(input.webContentsId)) {
      this.removeWebContents(input.webContentsId);
    }

    this.registrationsByWebContentsId.set(input.webContentsId, {
      browserId: input.browserId,
      hostWebContentsId: input.hostWebContentsId,
    });
    this.webContentsIdsByHostAndBrowserId.set(hostBrowserKey, input.webContentsId);
  }

  public unregisterWebContents(webContentsId: number): void {
    if (!this.registrationsByWebContentsId.has(webContentsId)) {
      return;
    }

    this.removeWebContents(webContentsId);
  }

  public getBrowserIdForWebContents(webContentsId: number): string | null {
    return this.registrationsByWebContentsId.get(webContentsId)?.browserId ?? null;
  }

  public getRegistrationForWebContents(
    webContentsId: number,
  ): BrowserWebContentsRegistration | null {
    return this.registrationsByWebContentsId.get(webContentsId) ?? null;
  }

  public getWebContentsIdForBrowserInHostWindow(
    hostWebContentsId: number,
    browserId: string,
  ): number | null {
    return (
      this.webContentsIdsByHostAndBrowserId.get(
        this.hostBrowserKey(hostWebContentsId, browserId),
      ) ?? null
    );
  }

  public listBrowserIds(): string[] {
    return Array.from(
      new Set(Array.from(this.registrationsByWebContentsId.values(), ({ browserId }) => browserId)),
    ).sort();
  }

  public registerWorkspace(input: BrowserWorkspaceRegistration): void {
    this.scopesByBrowserId.set(input.browserId, {
      serverId: input.serverId,
      workspaceId: input.workspaceId,
    });
  }

  public unregisterBrowser(browserId: string): void {
    for (const [webContentsId, registration] of this.registrationsByWebContentsId) {
      if (registration.browserId === browserId) {
        this.registrationsByWebContentsId.delete(webContentsId);
        this.webContentsIdsByHostAndBrowserId.delete(
          this.hostBrowserKey(registration.hostWebContentsId, browserId),
        );
      }
    }
    this.scopesByBrowserId.delete(browserId);
    this.deleteActiveBrowserReferences(browserId);
  }

  public unregisterBrowserFromHost(hostWebContentsId: number, browserId: string): void {
    const webContentsId = this.getWebContentsIdForBrowserInHostWindow(hostWebContentsId, browserId);
    if (webContentsId !== null) {
      this.unregisterWebContents(webContentsId);
    }
  }

  public getScope(browserId: string): BrowserWorkspaceScope | null {
    return this.scopesByBrowserId.get(browserId) ?? null;
  }

  public hasBrowserInOtherHostWindow(hostWebContentsId: number, browserId: string): boolean {
    for (const registration of this.registrationsByWebContentsId.values()) {
      if (
        registration.browserId === browserId &&
        registration.hostWebContentsId !== hostWebContentsId
      ) {
        return true;
      }
    }
    return false;
  }

  public unregisterHostWebContents(hostWebContentsId: number): void {
    for (const [webContentsId, registration] of this.registrationsByWebContentsId) {
      if (registration.hostWebContentsId === hostWebContentsId) {
        this.unregisterWebContents(webContentsId);
      }
    }
    this.activeBrowserIdsByHostWindow.delete(hostWebContentsId);
  }

  public listBrowserIdsForWorkspace(scope: BrowserWorkspaceScope): string[] {
    return this.listBrowserIds().filter((browserId) => {
      const registered = this.scopesByBrowserId.get(browserId);
      return (
        registered !== undefined &&
        registered.serverId === scope.serverId &&
        registered.workspaceId === scope.workspaceId
      );
    });
  }

  public setWorkspaceActiveBrowser(input: {
    hostWebContentsId: number;
    serverId: string;
    workspaceId: string;
    browserId: string | null;
  }): void {
    const scopeKey = this.scopeKey(input);
    if (input.browserId === null) {
      const activeBrowserIdsByScope = this.activeBrowserIdsByHostWindow.get(
        input.hostWebContentsId,
      );
      if (!activeBrowserIdsByScope) {
        return;
      }
      activeBrowserIdsByScope.delete(scopeKey);
      if (activeBrowserIdsByScope.size === 0) {
        this.activeBrowserIdsByHostWindow.delete(input.hostWebContentsId);
      }
      return;
    }
    const existingScope = this.scopesByBrowserId.get(input.browserId);
    if (
      existingScope &&
      (existingScope.serverId !== input.serverId || existingScope.workspaceId !== input.workspaceId)
    ) {
      return;
    }
    const activeBrowserIdsByScope =
      this.activeBrowserIdsByHostWindow.get(input.hostWebContentsId) ?? new Map<string, string>();
    activeBrowserIdsByScope.delete(scopeKey);
    activeBrowserIdsByScope.set(scopeKey, input.browserId);
    this.activeBrowserIdsByHostWindow.delete(input.hostWebContentsId);
    this.activeBrowserIdsByHostWindow.set(input.hostWebContentsId, activeBrowserIdsByScope);
  }

  public getActiveBrowserIdForHostWindow(hostWebContentsId: number): string | null {
    return (
      Array.from(this.activeBrowserIdsByHostWindow.get(hostWebContentsId)?.values() ?? []).at(-1) ??
      null
    );
  }

  public getActiveBrowserIdForWorkspaceInHostWindow(
    hostWebContentsId: number,
    scope: BrowserWorkspaceScope,
  ): string | null {
    return (
      this.activeBrowserIdsByHostWindow.get(hostWebContentsId)?.get(this.scopeKey(scope)) ?? null
    );
  }

  public getMostRecentActiveBrowserIdForWorkspace(scope: BrowserWorkspaceScope): string | null {
    const scopeKey = this.scopeKey(scope);
    const activeBrowserIdsByHostWindow = Array.from(this.activeBrowserIdsByHostWindow.values());
    for (let index = activeBrowserIdsByHostWindow.length - 1; index >= 0; index -= 1) {
      const browserId = activeBrowserIdsByHostWindow[index].get(scopeKey);
      if (browserId) {
        return browserId;
      }
    }
    return null;
  }

  private deleteActiveBrowserReferences(browserId: string): void {
    for (const [hostWebContentsId, activeBrowserIdsByWorkspace] of this
      .activeBrowserIdsByHostWindow) {
      for (const [workspaceId, activeBrowserId] of activeBrowserIdsByWorkspace) {
        if (activeBrowserId === browserId) {
          activeBrowserIdsByWorkspace.delete(workspaceId);
        }
      }
      if (activeBrowserIdsByWorkspace.size === 0) {
        this.activeBrowserIdsByHostWindow.delete(hostWebContentsId);
      }
    }
  }

  private deleteActiveBrowserReferencesInHostWindow(
    browserId: string,
    hostWebContentsId: number,
  ): void {
    const activeBrowserIdsByWorkspace = this.activeBrowserIdsByHostWindow.get(hostWebContentsId);
    if (!activeBrowserIdsByWorkspace) {
      return;
    }
    for (const [workspaceId, activeBrowserId] of activeBrowserIdsByWorkspace) {
      if (activeBrowserId === browserId) {
        activeBrowserIdsByWorkspace.delete(workspaceId);
      }
    }
    if (activeBrowserIdsByWorkspace.size === 0) {
      this.activeBrowserIdsByHostWindow.delete(hostWebContentsId);
    }
  }

  private removeWebContents(
    webContentsId: number,
    options: { preserveActiveBrowser?: boolean } = {},
  ): void {
    const registration = this.registrationsByWebContentsId.get(webContentsId);
    if (!registration) {
      return;
    }
    const { browserId, hostWebContentsId } = registration;

    this.registrationsByWebContentsId.delete(webContentsId);
    this.webContentsIdsByHostAndBrowserId.delete(this.hostBrowserKey(hostWebContentsId, browserId));

    if (
      !options.preserveActiveBrowser &&
      !this.hasBrowserInHostWindow(browserId, hostWebContentsId)
    ) {
      this.deleteActiveBrowserReferencesInHostWindow(browserId, hostWebContentsId);
    }
  }

  private hasBrowserInHostWindow(browserId: string, hostWebContentsId: number): boolean {
    return this.webContentsIdsByHostAndBrowserId.has(
      this.hostBrowserKey(hostWebContentsId, browserId),
    );
  }

  private hostBrowserKey(hostWebContentsId: number, browserId: string): string {
    return `${hostWebContentsId}:${browserId}`;
  }

  private scopeKey(scope: BrowserWorkspaceScope): string {
    return JSON.stringify([scope.serverId, scope.workspaceId]);
  }
}
