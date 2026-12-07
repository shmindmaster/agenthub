set -euo pipefail

# E2B's k3s template starts the node and DNS asynchronously.
timeout 120s sh -c 'until kubectl get node -o name | grep -q .; do sleep 1; done'
kubectl wait --for=condition=Ready node --all --timeout=120s
timeout 120s sh -c 'until kubectl get pod --namespace=kube-system --selector=k8s-app=kube-dns -o name | grep -q .; do sleep 1; done'
kubectl wait --for=condition=Ready pod --namespace=kube-system --selector=k8s-app=kube-dns --timeout=120s
kubectl get nodes -o wide
