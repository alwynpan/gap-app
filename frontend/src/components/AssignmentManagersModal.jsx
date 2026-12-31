import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '@/utils/api';
import { API_BASE } from '../config.js';
import Modal from './Modal.jsx';

/**
 * Modal for choosing who manages an assignment (admin only).
 * Lists every assignment manager account, with the current managers ticked.
 * The API replaces the whole list, so saving stays disabled until it has loaded.
 *
 * @param {object} props
 * @param {{id: string, name: string}} props.assignment
 * @param {() => void} props.onClose Called when the dialog is dismissed without saving.
 * @param {() => void} props.onSaved Called after the new list is stored.
 */
function AssignmentManagersModal({ assignment, onClose, onSaved }) {
  const [candidates, setCandidates] = useState(null);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.get(`${API_BASE}/assignments/${assignment.id}/managers`),
      api.get(`${API_BASE}/users`, { params: { role: 'assignment_manager' } }),
    ])
      .then(([managersRes, usersRes]) => {
        if (cancelled) {
          return;
        }
        setCandidates(usersRes.data.users);
        setSelectedIds(new Set(managersRes.data.managers.map((m) => m.id)));
      })
      .catch(() => {
        if (!cancelled) {
          setError('Failed to load assignment managers');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [assignment.id]);

  const toggle = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  };

  // Built from the candidates: the API rejects a former manager whose role has changed.
  const userIds = (candidates || []).map((c) => c.id).filter((id) => selectedIds.has(id));

  const handleSave = async () => {
    setError('');
    setSaving(true);
    try {
      await api.put(`${API_BASE}/assignments/${assignment.id}/managers`, { userIds });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to update assignment managers');
      setSaving(false);
    }
  };

  // Escape and backdrop clicks too: a late save must not close a dialog opened after this one.
  const handleClose = () => {
    if (!saving) {
      onClose();
    }
  };

  return (
    <Modal title={`Managers — ${assignment.name}`} onClose={handleClose}>
      <p className="mb-4 text-sm text-gray-600">
        Managers run the groups in this assignment and look after the members of its subject.
      </p>
      {error && (
        <div role="alert" className="mb-3 bg-red-50 border border-red-200 text-red-600 px-4 py-3 rounded-md text-sm">
          {error}
        </div>
      )}
      {!candidates && !error && <p className="mb-3 text-sm text-gray-500">Loading...</p>}
      {candidates?.length === 0 && (
        <p className="mb-3 text-sm text-gray-600">
          There are no assignment manager accounts yet. Create one, or change a user&apos;s role, on the{' '}
          <Link to="/users" className="text-primary-600 hover:text-primary-700 font-medium">
            Users page
          </Link>
          .
        </p>
      )}
      {candidates?.length > 0 && (
        <div className="mb-3 space-y-2">
          {candidates.map((c) => (
            <label key={c.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={selectedIds.has(c.id)}
                onChange={() => toggle(c.id)}
                disabled={saving}
                className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
              />
              <span className="text-sm text-gray-700">
                {c.first_name} {c.last_name} <span className="text-gray-500">({c.username})</span>
                {!c.enabled && <span className="text-red-600"> – account disabled</span>}
              </span>
            </label>
          ))}
        </div>
      )}
      {candidates?.length > 0 && userIds.length === 0 && (
        <div className="mb-3 bg-yellow-50 border border-yellow-200 text-yellow-800 px-4 py-3 rounded-md text-sm">
          No manager is selected. Only admins will be able to manage this assignment.
        </div>
      )}
      <div className="flex justify-end space-x-3">
        <button
          type="button"
          onClick={handleClose}
          disabled={saving}
          className="px-4 py-2 text-gray-700 hover:text-gray-900"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || !candidates}
          className="px-4 py-2 bg-primary-600 text-white rounded-md hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}

export default AssignmentManagersModal;
