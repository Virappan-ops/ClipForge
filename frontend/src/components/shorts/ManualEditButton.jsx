import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { shortsApi } from '../../services/shorts.js';
import { useSession } from '../../services/session.js';
import { Button } from '../ui/Surfaces.jsx';

export function isManualEditEligible(video, token = true) {
  if (!token || !video?._id || video.status === 'deleting' || !video.proxyPath || !video.audioPath) {
    return false;
  }
  const sourceHash = video.ingest?.source?.sha256;
  if (!sourceHash) return true;
  return video.ingest.thumbnailHash === sourceHash &&
    video.ingest.proxyHash === sourceHash &&
    video.ingest.audioHash === sourceHash;
}

export default function ManualEditButton({video}) {
  const navigate = useNavigate();
  const token = useSession(state => state.token);
  const eligible = isManualEditEligible(video, Boolean(token));
  const open = useMutation({
    mutationFn: () => shortsApi.manual(token, video._id),
    onSuccess: ({short}) => navigate('/editor/' + encodeURIComponent(short.editId)),
    onError: error => toast.error(error.message),
  });
  const reason = video?.status === 'deleting'
    ? 'Video deletion is in progress'
    : !eligible
      ? 'Complete video processing before editing'
      : undefined;
  return <Button type="button" variant="secondary" disabled={!eligible || open.isPending} title={reason}
    onClick={() => open.mutate()}>Edit video</Button>;
}
