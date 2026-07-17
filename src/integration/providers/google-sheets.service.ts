import { Injectable, Logger } from '@nestjs/common';
import { createSign } from 'crypto';
import {
  GoogleSheetsCredentialsStore,
  GoogleServiceAccount,
} from '../google-sheets-credentials.store';

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

@Injectable()
export class GoogleSheetsService {
  private readonly logger = new Logger(GoogleSheetsService.name);
  private tokenCache: TokenCache | null = null;

  constructor(private readonly creds: GoogleSheetsCredentialsStore) {}

  isConfigured(): boolean {
    return this.creds.isConfigured();
  }

  getClientEmail(): string | null {
    return this.creds.getClientEmail();
  }

  /**
   * Append one or more rows at the end of the sheet/table.
   * range e.g. "Dec-8-2021!A:F" or "Sheet1"
   */
  async appendRows(
    spreadsheetId: string,
    range: string,
    values: string[][],
  ): Promise<{ updatedRange?: string; updates?: unknown }> {
    const token = await this.getAccessToken();
    const encodedRange = encodeURIComponent(range);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodedRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(this.formatError('append', res.status, data));
    }
    return data as { updatedRange?: string; updates?: unknown };
  }

  /**
   * Update a range (overwrite cells).
   * range e.g. "Dec-8-2021!A8:F8"
   */
  async updateRows(
    spreadsheetId: string,
    range: string,
    values: string[][],
  ): Promise<{ updatedRange?: string }> {
    const token = await this.getAccessToken();
    const encodedRange = encodeURIComponent(range);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodedRange}?valueInputOption=USER_ENTERED`;

    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(this.formatError('update', res.status, data));
    }
    return data as { updatedRange?: string };
  }

  /** Update many cells/ranges in one call (partial column updates). */
  async batchUpdateValues(
    spreadsheetId: string,
    data: { range: string; values: string[][] }[],
  ): Promise<{ totalUpdatedCells?: number }> {
    if (!data.length) return { totalUpdatedCells: 0 };
    const token = await this.getAccessToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(this.formatError('batchUpdate', res.status, body));
    }
    return {
      totalUpdatedCells: Number(body['totalUpdatedCells'] ?? 0),
    };
  }

  /** Column index 0 → A, 25 → Z, 26 → AA */
  columnIndexToLetter(index: number): string {
    let n = index + 1;
    let s = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  async readRows(
    spreadsheetId: string,
    range: string,
  ): Promise<string[][]> {
    const token = await this.getAccessToken();
    const encodedRange = encodeURIComponent(range);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodedRange}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json().catch(() => ({}))) as {
      values?: string[][];
      error?: unknown;
    };
    if (!res.ok) {
      throw new Error(
        this.formatError('read', res.status, data as Record<string, unknown>),
      );
    }
    return data.values ?? [];
  }

  /** n8n-style: list tabs inside a spreadsheet document. */
  async listSheets(
    spreadsheetId: string,
  ): Promise<{ title: string; sheetId: number }[]> {
    const meta = await this.getSpreadsheetMeta(spreadsheetId);
    return meta.sheets;
  }

  /** Document title + tab list (for email links / UI). */
  async getSpreadsheetMeta(spreadsheetId: string): Promise<{
    title: string;
    sheets: { title: string; sheetId: number }[];
  }> {
    const token = await this.getAccessToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title,sheets.properties`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await res.json().catch(() => ({}))) as {
      properties?: { title?: string };
      sheets?: { properties?: { title?: string; sheetId?: number } }[];
      error?: unknown;
    };
    if (!res.ok) {
      throw new Error(
        this.formatError(
          'getSpreadsheetMeta',
          res.status,
          data as Record<string, unknown>,
        ),
      );
    }
    const sheets = (data.sheets ?? [])
      .map((s) => ({
        title: String(s.properties?.title ?? ''),
        sheetId: Number(s.properties?.sheetId ?? 0),
      }))
      .filter((s) => s.title.length > 0);
    return {
      title: String(data.properties?.title ?? '').trim() || spreadsheetId,
      sheets,
    };
  }

  /** First row = column headers (n8n Filters / column picker). */
  async getHeaders(
    spreadsheetId: string,
    sheetName: string,
  ): Promise<string[]> {
    const range = `'${sheetName.replace(/'/g, "''")}'!1:1`;
    const rows = await this.readRows(spreadsheetId, range);
    const headers = (rows[0] ?? []).map((h) => String(h ?? '').trim());
    return headers.filter((h) => h.length > 0);
  }

  /**
   * Delete sheet rows by 1-based row numbers (header = 1).
   * Deletes highest rows first so indexes stay valid.
   */
  async deleteRows(
    spreadsheetId: string,
    sheetId: number,
    rowNumbers: number[],
  ): Promise<{ deleted: number }> {
    const unique = [...new Set(rowNumbers.filter((n) => n >= 2))].sort(
      (a, b) => b - a,
    );
    if (!unique.length) return { deleted: 0 };

    const token = await this.getAccessToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
    const requests = unique.map((rowNum) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: rowNum - 1,
          endIndex: rowNum,
        },
      },
    }));

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(this.formatError('deleteRows', res.status, data));
    }
    return { deleted: unique.length };
  }

  async getSheetId(
    spreadsheetId: string,
    sheetName: string,
  ): Promise<number | null> {
    const sheets = await this.listSheets(spreadsheetId);
    const hit = sheets.find(
      (s) => s.title.toLowerCase() === sheetName.toLowerCase(),
    );
    return hit ? hit.sheetId : null;
  }

  extractSpreadsheetId(input: string): string {
    if (!input) return '';
    const m = input.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (m?.[1]) return m[1];
    return input.replace(/[?#].*$/, '').trim();
  }

  private formatError(
    op: string,
    status: number,
    data: Record<string, unknown>,
  ): string {
    const err = data['error'] as
      | { message?: string; status?: string }
      | string
      | undefined;
    const msg =
      typeof err === 'object' && err?.message
        ? err.message
        : JSON.stringify(data);
    return `Google Sheets ${op} failed (${status}): ${msg}`;
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.tokenCache && this.tokenCache.expiresAt > now + 60_000) {
      return this.tokenCache.accessToken;
    }

    const sa = this.creds.get();
    if (!sa?.client_email || !sa.private_key) {
      throw new Error(
        'Google Sheets credentials missing — paste Service Account JSON in Settings',
      );
    }

    const jwt = this.createSignedJwt(sa);
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!res.ok || !data.access_token) {
      throw new Error(
        `Google auth failed: ${data.error_description || data.error || res.status}`,
      );
    }

    this.tokenCache = {
      accessToken: data.access_token,
      expiresAt: now + (data.expires_in ?? 3600) * 1000,
    };
    this.logger.debug('Google Sheets access token refreshed');
    return data.access_token;
  }

  private createSignedJwt(sa: GoogleServiceAccount): string {
    const header = { alg: 'RS256', typ: 'JWT' };
    const now = Math.floor(Date.now() / 1000);
    const claim = {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    };

    const encode = (obj: object) =>
      Buffer.from(JSON.stringify(obj))
        .toString('base64url')
        .replace(/=+$/, '');

    const unsigned = `${encode(header)}.${encode(claim)}`;
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer
      .sign(sa.private_key)
      .toString('base64url')
      .replace(/=+$/, '');
    return `${unsigned}.${signature}`;
  }
}
