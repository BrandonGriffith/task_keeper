import { useCallback, useRef, useState } from 'react';

export function useAgenda({ api, activeUserId }) {
  const [agenda, setAgenda] = useState([]);
  const [agendaLoaded, setAgendaLoaded] = useState(false);
  const agendaGeneration = useRef(0);

  const refreshAgenda = useCallback(async () => {
    const requestUserId = activeUserId.current;
    if (!requestUserId) return;
    const requestGeneration = ++agendaGeneration.current;
    const result = await api('/tasks/agenda');
    if (activeUserId.current === requestUserId && agendaGeneration.current === requestGeneration) {
      setAgenda(result.occurrences);
      setAgendaLoaded(true);
    }
  }, [api, activeUserId]);

  function resetForActivation() {
    agendaGeneration.current += 1;
    setAgenda([]);
    setAgendaLoaded(false);
  }

  function clearAgendaData() {
    setAgenda([]);
    setAgendaLoaded(false);
  }

  return { agenda, agendaLoaded, refreshAgenda, resetForActivation, clearAgendaData };
}
