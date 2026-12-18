import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import ContentExportButton from './ContentExportButton';
import { AuthContext } from '../auth/AuthContext';
import apiClient from '../api/client';
import { ApiError } from '../api/client';
import { downloadBlob } from '../utils/download';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

vi.mock('../utils/download', () => ({
  downloadBlob: vi.fn(),
  downloadJson: vi.fn(),
  csvBlob: vi.fn(),
}));

const user = {
  id: 'u1',
  email: 'admin@example.com',
  display_name: 'Admin',
  role: 'org_admin' as const,
  organization_id: 'org-1',
  organization_slug: 'test-org',
};

const zipAnswer = (fileName: string) => ({
  data: new Blob(['zip'], { type: 'application/zip' }),
  headers: { 'content-disposition': `attachment; filename="${fileName}"` },
});

const renderButton = (props: Partial<Parameters<typeof ContentExportButton>[0]> = {}) =>
  render(
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn(),
        needsTwoFactorSetup: () => false,
      }}
    >
      <ContentExportButton kind="rallye" id="r1" onError={vi.fn()} {...props} />
    </AuthContext.Provider>,
  );

describe('ContentExportButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('downloads the file under the name the API sends', async () => {
    vi.mocked(apiClient.get).mockResolvedValue(zipAnswer('meine-rallye.zip'));
    renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    await waitFor(() => {
      expect(downloadBlob).toHaveBeenCalledTimes(1);
    });
    expect(apiClient.get).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1/export', {
      responseType: 'blob',
    });
    const [fileName, blob] = vi.mocked(downloadBlob).mock.calls[0];
    expect(fileName).toBe('meine-rallye.zip');
    expect((blob as Blob).type).toBe('application/zip');
  });

  it('falls back to a generic file name without the internal id when the API sends none', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({
      data: new Blob(['zip'], { type: 'application/zip' }),
      headers: {},
    });
    renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    await waitFor(() => {
      expect(downloadBlob).toHaveBeenCalledTimes(1);
    });
    const [fileName] = vi.mocked(downloadBlob).mock.calls[0];
    expect(fileName).toBe('rallye.zip');
  });

  it('disables the button and says that the file is being built', async () => {
    let answer: (value: { data: Blob; headers: Record<string, string> }) => void = () => {};
    vi.mocked(apiClient.get).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    const busy = screen.getByRole('button', { name: 'Wird erstellt…' });
    expect(busy).toBeDisabled();

    answer(zipAnswer('r.zip'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Exportieren' })).toBeEnabled(),
    );
  });

  it('words a coded refusal in the interface language through onError', async () => {
    vi.mocked(apiClient.get).mockRejectedValue(
      new ApiError(413, 'The content file is too large', 'CONTENT_TRANSFER_TOO_LARGE', {}),
    );
    const onError = vi.fn();
    renderButton({ onError });

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(onError).toHaveBeenLastCalledWith(
      'Der Inhalt ist zu groß für eine Datei. Reduziere zum Beispiel Bilder und versuche es erneut.',
    );
    expect(downloadBlob).not.toHaveBeenCalled();
    // The page can offer the button again.
    expect(screen.getByRole('button', { name: 'Exportieren' })).toBeEnabled();
  });

  it('takes the message of an earlier attempt away when a new one starts', async () => {
    vi.mocked(apiClient.get).mockResolvedValue(zipAnswer('r.zip'));
    const onError = vi.fn();
    renderButton({ onError });

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(null);
  });

  it('has no axe violation while the file is built', async () => {
    vi.mocked(apiClient.get).mockReturnValue(new Promise(() => {}));
    const { baseElement } = renderButton();

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    expect(await axe(baseElement)).toHaveNoViolations();
  });

  it('asks before the download when the page holds unsaved changes', async () => {
    vi.mocked(apiClient.get).mockResolvedValue(zipAnswer('r.zip'));
    renderButton({ unsavedChanges: true });

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));
    expect(apiClient.get).not.toHaveBeenCalled();

    // The confirmation says that the file holds the last saved state.
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/Die Datei enthält den zuletzt gespeicherten Stand/),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem exportieren' }));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
  });

  it('exports nothing when the unsaved-changes dialog is cancelled', async () => {
    vi.mocked(apiClient.get).mockResolvedValue(zipAnswer('r.zip'));
    renderButton({ unsavedChanges: true });

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));

    expect(apiClient.get).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('has no axe accessibility violation', async () => {
    const { baseElement } = renderButton({ unsavedChanges: true });
    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));
    await screen.findByRole('dialog');

    expect(await axe(baseElement)).toHaveNoViolations();
  });
});
