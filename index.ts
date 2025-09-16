import * as vscode from 'vscode';
import axios from 'axios';

// Types
interface BaselineFeature {
  feature_id: string;
  name: string;
  baseline: {
    status: 'limited' | 'newly' | 'widely';
    low_date?: string;
    high_date?: string;
  };
  spec: {
    links: Array<{ url: string; title: string }>;
  };
  group?: string[];
}

interface FeatureMatch {
  feature: BaselineFeature;
  range: vscode.Range;
  text: string;
}

class BaselineDataProvider {
  private cache: Map<string, BaselineFeature> = new Map();
  private cacheTimestamp: number = 0;
  private readonly CACHE_DURATION = 3600000; // 1 hour
  private readonly API_BASE = 'https://api.webstatus.dev/v1/features';

  async getFeatureData(featureId: string): Promise<BaselineFeature | null> {
    if (this.isCacheValid() && this.cache.has(featureId)) {
      return this.cache.get(featureId) || null;
    }

    try {
      const query = encodeURIComponent(`id:${featureId}`);
      const response = await axios.get(`${this.API_BASE}?q=${query}`);
      
      if (response.data?.data?.length > 0) {
        const feature = response.data.data[0] as BaselineFeature;
        this.cache.set(featureId, feature);
        this.cacheTimestamp = Date.now();
        return feature;
      }
    } catch (error) {
      console.error('Error fetching baseline data:', error);
    }
    
    return null;
  }

  async getAllFeatures(): Promise<BaselineFeature[]> {
    if (this.isCacheValid() && this.cache.size > 0) {
      return Array.from(this.cache.values());
    }

    const features: BaselineFeature[] = [];
    let nextPageToken: string | undefined;

    try {
      do {
        let url = `${this.API_BASE}?q=${encodeURIComponent('-baseline_status:limited')}`;
        if (nextPageToken) {
          url += `&page_token=${encodeURIComponent(nextPageToken)}`;
        }

        const response = await axios.get(url);
        if (response.data?.data) {
          features.push(...response.data.data);
          nextPageToken = response.data.metadata?.next_page_token;
        } else {
          break;
        }
      } while (nextPageToken);

      // Update cache
      this.cache.clear();
      features.forEach(feature => {
        this.cache.set(feature.feature_id, feature);
      });
      this.cacheTimestamp = Date.now();

    } catch (error) {
      console.error('Error fetching all baseline features:', error);
    }

    return features;
  }

  private isCacheValid(): boolean {
    const config = vscode.workspace.getConfiguration('baselineInspector');
    const cacheTimeout = config.get<number>('cacheTimeout', this.CACHE_DURATION);
    return Date.now() - this.cacheTimestamp < cacheTimeout;
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheTimestamp = 0;
  }
}

class BaselineFeatureDetector {
  private static readonly CSS_PROPERTIES = /([a-z-]+)\s*:/g;
  private static readonly JS_APIS = /\b(Promise|fetch|async|await|const|let|Array\.from|Object\.assign)\b/g;
  private static readonly HTML_ELEMENTS = /<([a-z][a-z0-9-]*)/gi;

  static detectFeatures(document: vscode.TextDocument): Array<{text: string, range: vscode.Range, type: 'css' | 'js' | 'html'}> {
    const text = document.getText();
    const features: Array<{text: string, range: vscode.Range, type: 'css' | 'js' | 'html'}> = [];

    // Detect CSS properties
    if (document.languageId === 'css' || document.languageId === 'html') {
      let match;
      while ((match = this.CSS_PROPERTIES.exec(text)) !== null) {
        const startPos = document.positionAt(match.index);
        const endPos = document.positionAt(match.index + match[0].length);
        features.push({
          text: match[1],
          range: new vscode.Range(startPos, endPos),
          type: 'css'
        });
      }
    }

    // Detect JavaScript APIs
    if (['javascript', 'typescript', 'javascriptreact', 'typescriptreact'].includes(document.languageId)) {
      let match;
      this.JS_APIS.lastIndex = 0;
      while ((match = this.JS_APIS.exec(text)) !== null) {
        const startPos = document.positionAt(match.index);
        const endPos = document.positionAt(match.index + match[0].length);
        features.push({
          text: match[1],
          range: new vscode.Range(startPos, endPos),
          type: 'js'
        });
      }
    }

    // Detect HTML elements
    if (document.languageId === 'html') {
      let match;
      this.HTML_ELEMENTS.lastIndex = 0;
      while ((match = this.HTML_ELEMENTS.exec(text)) !== null) {
        const startPos = document.positionAt(match.index + 1); // Skip the '<'
        const endPos = document.positionAt(match.index + match[0].length);
        features.push({
          text: match[1],
          range: new vscode.Range(startPos, endPos),
          type: 'html'
        });
      }
    }

    return features;
  }
}

class BaselineDecorationProvider {
  private decorationTypes: Map<string, vscode.TextEditorDecorationType> = new Map();

  constructor() {
    this.createDecorationTypes();
  }

  private createDecorationTypes(): void {
    const config = vscode.workspace.getConfiguration('baselineInspector');
    
    this.decorationTypes.set('widely', vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('baselineInspector.widelySupported'),
      borderRadius: '3px',
      opacity: '0.3',
      gutterIconPath: '$(check)',
      gutterIconSize: 'contain'
    }));

    this.decorationTypes.set('newly', vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('baselineInspector.newlySupported'),
      borderRadius: '3px',
      opacity: '0.3',
      gutterIconPath: '$(clock)',
      gutterIconSize: 'contain'
    }));

    this.decorationTypes.set('limited', vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('baselineInspector.limitedSupport'),
      borderRadius: '3px',
      opacity: '0.3',
      gutterIconPath: '$(warning)',
      gutterIconSize: 'contain'
    }));
  }

  applyDecorations(editor: vscode.TextEditor, featureMatches: FeatureMatch[]): void {
    const decorationsByStatus: Map<string, vscode.DecorationOptions[]> = new Map();
    decorationsByStatus.set('widely', []);
    decorationsByStatus.set('newly', []);
    decorationsByStatus.set('limited', []);

    featureMatches.forEach(match => {
      const status = match.feature.baseline.status;
      const decorations = decorationsByStatus.get(status) || [];
      
      decorations.push({
        range: match.range,
        hoverMessage: this.createHoverMessage(match.feature)
      });
    });

    // Apply decorations
    decorationsByStatus.forEach((decorations, status) => {
      const decorationType = this.decorationTypes.get(status);
      if (decorationType) {
        editor.setDecorations(decorationType, decorations);
      }
    });
  }

  private createHoverMessage(feature: BaselineFeature): vscode.MarkdownString {
    const markdown = new vscode.MarkdownString();
    
    const statusEmoji = {
      'widely': '🟢',
      'newly': '🟡', 
      'limited': '🔴'
    }[feature.baseline.status];

    markdown.appendMarkdown(`**${feature.name}** ${statusEmoji}\n\n`);
    markdown.appendMarkdown(`**Status:** ${feature.baseline.status.toUpperCase()}\n\n`);
    
    if (feature.baseline.low_date) {
      markdown.appendMarkdown(`**Baseline Since:** ${feature.baseline.low_date}\n\n`);
    }
    
    if (feature.baseline.high_date) {
      markdown.appendMarkdown(`**Widely Available Since:** ${feature.baseline.high_date}\n\n`);
    }

    if (feature.spec?.links?.length > 0) {
      markdown.appendMarkdown(`**Specification:** [${feature.spec.links[0].title}](${feature.spec.links[0].url})\n\n`);
    }

    return markdown;
  }

  dispose(): void {
    this.decorationTypes.forEach(decorationType => decorationType.dispose());
  }
}

class BaselineFeaturesTreeProvider implements vscode.TreeDataProvider<BaselineFeature> {
  private _onDidChangeTreeData: vscode.EventEmitter<BaselineFeature | undefined | null | void> = new vscode.EventEmitter<BaselineFeature | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<BaselineFeature | undefined | null | void> = this._onDidChangeTreeData.event;

  private features: FeatureMatch[] = [];

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  updateFeatures(features: FeatureMatch[]): void {
    this.features = features;
    this.refresh();
  }

  getTreeItem(element: BaselineFeature): vscode.TreeItem {
    const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
    
    const statusEmoji = {
      'widely': '🟢',
      'newly': '🟡',
      'limited': '🔴'
    }[element.baseline.status];
    
    item.label = `${statusEmoji} ${element.name}`;
    item.tooltip = `Status: ${element.baseline.status}`;
    item.description = element.baseline.status;
    
    return item;
  }

  getChildren(element?: BaselineFeature): Thenable<BaselineFeature[]> {
    if (!element) {
      return Promise.resolve(this.features.map(match => match.feature));
    }
    return Promise.resolve([]);
  }
}

// Extension activation
export function activate(context: vscode.ExtensionContext) {
  console.log('Baseline Inspector extension is now active!');

  const dataProvider = new BaselineDataProvider();
  const decorationProvider = new BaselineDecorationProvider();
  const treeProvider = new BaselineFeaturesTreeProvider();

  // Register tree view
  vscode.window.createTreeView('baseline-inspector.featuresView', {
    treeDataProvider: treeProvider
  });

  // Document change handler
  async function analyzeDocument(document: vscode.TextDocument) {
    if (!document || !vscode.window.activeTextEditor) {
      return;
    }

    const features = BaselineFeatureDetector.detectFeatures(document);
    const featureMatches: FeatureMatch[] = [];

    // Get baseline data for detected features
    for (const detectedFeature of features) {
      // Map detected text to feature IDs (this would need a more sophisticated mapping)
      const featureData = await dataProvider.getFeatureData(detectedFeature.text);
      if (featureData) {
        featureMatches.push({
          feature: featureData,
          range: detectedFeature.range,
          text: detectedFeature.text
        });
      }
    }

    // Apply decorations
    const config = vscode.workspace.getConfiguration('baselineInspector');
    if (config.get('enableInlineIndicators', true)) {
      decorationProvider.applyDecorations(vscode.window.activeTextEditor, featureMatches);
    }

    // Update tree view
    treeProvider.updateFeatures(featureMatches);
  }

  // Event listeners
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(async (editor) => {
      if (editor) {
        await analyzeDocument(editor.document);
      }
    }),

    vscode.workspace.onDidChangeTextDocument(async (event) => {
      if (vscode.window.activeTextEditor && event.document === vscode.window.activeTextEditor.document) {
        await analyzeDocument(event.document);
      }
    }),

    // Commands
    vscode.commands.registerCommand('baseline-inspector.analyzeFile', async () => {
      if (vscode.window.activeTextEditor) {
        await analyzeDocument(vscode.window.activeTextEditor.document);
        vscode.window.showInformationMessage('File analyzed for Baseline features!');
      }
    }),

    vscode.commands.registerCommand('baseline-inspector.refreshData', async () => {
      dataProvider.clearCache();
      if (vscode.window.activeTextEditor) {
        await analyzeDocument(vscode.window.activeTextEditor.document);
      }
      vscode.window.showInformationMessage('Baseline data refreshed!');
    }),

    vscode.commands.registerCommand('baseline-inspector.generateReport', async () => {
      const features = await dataProvider.getAllFeatures();
      
      // Generate report
      const reportContent = `# Baseline Features Report
      
Generated: ${new Date().toISOString()}

## Summary
- Total features: ${features.length}
- Widely supported: ${features.filter(f => f.baseline.status === 'widely').length}
- Newly supported: ${features.filter(f => f.baseline.status === 'newly').length}
- Limited support: ${features.filter(f => f.baseline.status === 'limited').length}

## Features by Status

${['widely', 'newly', 'limited'].map(status => {
  const statusFeatures = features.filter(f => f.baseline.status === status);
  return `### ${status.toUpperCase()} (${statusFeatures.length})\n\n${statusFeatures.map(f => `- ${f.name}`).join('\n')}`;
}).join('\n\n')}
      `;
      
      const doc = await vscode.workspace.openTextDocument({
        content: reportContent,
        language: 'markdown'
      });
      await vscode.window.showTextDocument(doc);
    })
  );

  // Analyze current document on activation
  if (vscode.window.activeTextEditor) {
    analyzeDocument(vscode.window.activeTextEditor.document);
  }
}

export function deactivate() {
  // Cleanup
}
