import { useState, useEffect, useRef, useId } from 'react';
import api from '@/utils/api';
import { API_BASE } from '../config.js';

const SELECT_CLASS =
  'w-full border border-gray-300 rounded-md px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:bg-gray-50 disabled:text-gray-500';

const emptyList = { parentId: '', items: [] };

/**
 * Cascading Subject -> Assignment -> Group selects.
 * Fetches assignments for the selected subject and groups for the selected
 * assignment, caching responses per id so re-selecting doesn't refetch.
 * `allowedAssignmentIds` limits the assignments offered; null offers all of them.
 * `preselectedAssignmentId` is selected once the first list loads, if it is offered.
 */
function CascadingAssignmentSelect({
  subjects,
  value,
  onChange,
  showGroup = true,
  disabled = false,
  labels = {},
  allowedAssignmentIds = null,
  preselectedAssignmentId = '',
}) {
  // Each list is stored with the parent it was loaded for, so options of a
  // previous parent are never offered while the next list loads.
  const [assignmentList, setAssignmentList] = useState(emptyList);
  const [groupList, setGroupList] = useState(emptyList);
  const [error, setError] = useState('');
  const preselectedRef = useRef(preselectedAssignmentId);
  const assignmentsCacheRef = useRef(new Map());
  const groupsCacheRef = useRef(new Map());
  const idPrefix = useId();

  const subjectLabel = labels.subject || 'Subject';
  const assignmentLabel = labels.assignment || 'Assignment';
  const groupLabel = labels.group || 'Group';

  useEffect(() => {
    if (!value.subjectId) {
      return undefined;
    }
    const cached = assignmentsCacheRef.current.get(value.subjectId);
    if (cached) {
      setAssignmentList({ parentId: value.subjectId, items: cached });
      return undefined;
    }
    let cancelled = false;
    setError('');
    api
      .get(`${API_BASE}/subjects/${value.subjectId}`)
      .then((res) => {
        const fetched = res.data.assignments || [];
        assignmentsCacheRef.current.set(value.subjectId, fetched);
        if (!cancelled) {
          setAssignmentList({ parentId: value.subjectId, items: fetched });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAssignmentList({ parentId: value.subjectId, items: [] });
          setError('Failed to load options');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [value.subjectId]);

  useEffect(() => {
    if (!value.assignmentId || !showGroup) {
      return undefined;
    }
    const cached = groupsCacheRef.current.get(value.assignmentId);
    if (cached) {
      setGroupList({ parentId: value.assignmentId, items: cached });
      return undefined;
    }
    let cancelled = false;
    setError('');
    api
      .get(`${API_BASE}/assignments/${value.assignmentId}/groups`)
      .then((res) => {
        const fetched = res.data.groups || [];
        groupsCacheRef.current.set(value.assignmentId, fetched);
        if (!cancelled) {
          setGroupList({ parentId: value.assignmentId, items: fetched });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGroupList({ parentId: value.assignmentId, items: [] });
          setError('Failed to load options');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [value.assignmentId, showGroup]);

  const assignmentsReady = Boolean(value.subjectId) && assignmentList.parentId === value.subjectId;
  const groupsReady = Boolean(value.assignmentId) && groupList.parentId === value.assignmentId;
  const assignments = assignmentsReady
    ? assignmentList.items.filter((a) => !allowedAssignmentIds || allowedAssignmentIds.includes(a.id))
    : [];
  const groups = groupsReady ? groupList.items : [];

  // Report the preselected assignment only once it is known to be an offered
  // option, so the parent never acts on an unchecked id.
  useEffect(() => {
    const preselectedId = preselectedRef.current;
    if (!assignmentsReady || !preselectedId) {
      return;
    }
    preselectedRef.current = '';
    if (!value.assignmentId && assignments.some((a) => a.id === preselectedId)) {
      onChange({ ...value, assignmentId: preselectedId, groupId: '' });
    }
  });

  const groupOptionLabel = (group) =>
    group.max_members ? `${group.name} (${group.member_count}/${group.max_members})` : group.name;

  return (
    <div>
      <div className="mb-3">
        <label htmlFor={`${idPrefix}-subject`} className="block text-sm font-medium text-gray-700 mb-1">
          {subjectLabel}
        </label>
        <select
          id={`${idPrefix}-subject`}
          value={value.subjectId}
          onChange={(e) => onChange({ subjectId: e.target.value, assignmentId: '', groupId: '' })}
          disabled={disabled}
          className={SELECT_CLASS}
        >
          <option value="">Select subject</option>
          {subjects.map((subject) => (
            <option key={subject.id} value={subject.id}>
              {subject.name}
            </option>
          ))}
        </select>
      </div>
      <div className="mb-3">
        <label htmlFor={`${idPrefix}-assignment`} className="block text-sm font-medium text-gray-700 mb-1">
          {assignmentLabel}
        </label>
        <select
          id={`${idPrefix}-assignment`}
          value={value.assignmentId}
          onChange={(e) => onChange({ ...value, assignmentId: e.target.value, groupId: '' })}
          disabled={disabled || !assignmentsReady}
          className={SELECT_CLASS}
        >
          <option value="">Select assignment</option>
          {assignments.map((assignment) => (
            <option key={assignment.id} value={assignment.id}>
              {assignment.name}
            </option>
          ))}
        </select>
      </div>
      {showGroup && (
        <div className="mb-3">
          <label htmlFor={`${idPrefix}-group`} className="block text-sm font-medium text-gray-700 mb-1">
            {groupLabel}
          </label>
          <select
            id={`${idPrefix}-group`}
            value={value.groupId}
            onChange={(e) => onChange({ ...value, groupId: e.target.value })}
            disabled={disabled || !groupsReady}
            className={SELECT_CLASS}
          >
            <option value="">Select group</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {groupOptionLabel(group)}
              </option>
            ))}
          </select>
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}

export default CascadingAssignmentSelect;
