#!/usr/bin/env bash
# ==============================================================================
# ServiceOps Enterprise ITSM Platform — AWS Automated DevOps Deployment Script
# Targets: CloudFormation + Amazon ECR + Amazon ECS Fargate + RDS + EFS + ALB
# ==============================================================================
set -euo pipefail

CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

AWS_REGION="${AWS_REGION:-us-east-1}"
ENV_NAME="${ENV_NAME:-serviceops-prod}"
STACK_NAME="${STACK_NAME:-${ENV_NAME}}"
DESIRED_COUNT="${DESIRED_COUNT:-1}"
CREATE_NAT_GATEWAY="${CREATE_NAT_GATEWAY:-true}"
DB_PASSWORD="${DB_PASSWORD:-}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
CERTIFICATE_ARN="${CERTIFICATE_ARN:-}"
FRONTEND_URL="${FRONTEND_URL:-}"
CORS_ORIGIN="${CORS_ORIGIN:-}"
BREVO_API_KEY="${BREVO_API_KEY:-}"

echo -e "${CYAN}==============================================================================${NC}"
echo -e "${CYAN}        ServiceOps Enterprise ITSM — AWS Production Deployment Pipeline        ${NC}"
echo -e "${CYAN}==============================================================================${NC}\n"

command -v aws >/dev/null 2>&1 || { echo -e "${RED}[ERROR] AWS CLI is required.${NC}"; exit 1; }
command -v docker >/dev/null 2>&1 || { echo -e "${RED}[ERROR] Docker is required.${NC}"; exit 1; }

AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query 'Account' --output text)}"
ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
BACKEND_REPO="${ENV_NAME}-backend"
FRONTEND_REPO="${ENV_NAME}-frontend"
IMAGE_TAG="$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)"

echo -e "AWS Account:   ${GREEN}${AWS_ACCOUNT_ID}${NC}"
echo -e "AWS Region:    ${GREEN}${AWS_REGION}${NC}"
echo -e "Stack Name:    ${GREEN}${STACK_NAME}${NC}"
echo -e "Image Tag:     ${GREEN}${IMAGE_TAG}${NC}\n"

if [ -z "$ADMIN_EMAIL" ] || [ -z "$ADMIN_PASSWORD" ] || [ -z "$CORS_ORIGIN" ]; then
  echo -e "${RED}[ERROR] ADMIN_EMAIL, ADMIN_PASSWORD, and CORS_ORIGIN must be set.${NC}"
  exit 1
fi

# ------------------------------------------------------------------------------
# 1. Provision or Update Core AWS Infrastructure (Bootstraps ECR, VPC, RDS, ALB, EFS)
# ------------------------------------------------------------------------------
STACK_EXISTS=0
if aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" >/dev/null 2>&1; then
  STACK_EXISTS=1
fi

if [ "$STACK_EXISTS" -eq 0 ]; then
  if [ -z "$DB_PASSWORD" ]; then
    echo -e "${RED}[ERROR] DB_PASSWORD must be set when creating stack '${STACK_NAME}' for the first time.${NC}"
    echo "Example: DB_PASSWORD='YourStrongPassword123!' ./scripts/deploy-aws.sh"
    exit 1
  fi
  echo -e "${CYAN}[1/5] Provisioning AWS CloudFormation stack '${STACK_NAME}' (initial bootstrap)...${NC}"
  aws cloudformation deploy \
    --template-file infra/aws/cloudformation.yml \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --capabilities CAPABILITY_NAMED_IAM \
    --no-fail-on-empty-changeset \
    --parameter-overrides \
      EnvironmentName="$ENV_NAME" \
      CreateNatGateway="$CREATE_NAT_GATEWAY" \
      DBPassword="$DB_PASSWORD" \
      AdminEmail="$ADMIN_EMAIL" \
      AdminPassword="$ADMIN_PASSWORD" \
      CertificateArn="$CERTIFICATE_ARN" \
      FrontendUrl="$FRONTEND_URL" \
      CorsOrigin="$CORS_ORIGIN" \
      BrevoApiKey="$BREVO_API_KEY" \
      DesiredBackendCount=0 \
      DesiredFrontendCount=0
else
  echo -e "${CYAN}[1/5] CloudFormation stack '${STACK_NAME}' exists — reusing infrastructure...${NC}"
fi

# ------------------------------------------------------------------------------
# 2. Authenticate with Amazon ECR
# ------------------------------------------------------------------------------
echo -e "\n${CYAN}[2/5] Authenticating Docker with Amazon ECR (${ECR_REGISTRY})...${NC}"
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$ECR_REGISTRY"

# ------------------------------------------------------------------------------
# 3. Build & Push linux/amd64 Production Images
# ------------------------------------------------------------------------------
echo -e "\n${CYAN}[3/5] Building & pushing Backend and Frontend images (${IMAGE_TAG})...${NC}"
docker build --platform linux/amd64 \
  -t "${ECR_REGISTRY}/${BACKEND_REPO}:${IMAGE_TAG}" \
  -t "${ECR_REGISTRY}/${BACKEND_REPO}:latest" \
  -f backend/Dockerfile backend/

docker push "${ECR_REGISTRY}/${BACKEND_REPO}:${IMAGE_TAG}"
docker push "${ECR_REGISTRY}/${BACKEND_REPO}:latest"

docker build --platform linux/amd64 \
  --build-arg BACKEND_INTERNAL_URL="http://backend.${ENV_NAME}.local:4000" \
  --build-arg NEXT_PUBLIC_API_URL="/api/v1" \
  --build-arg NEXT_PUBLIC_WS_URL="" \
  -t "${ECR_REGISTRY}/${FRONTEND_REPO}:${IMAGE_TAG}" \
  -t "${ECR_REGISTRY}/${FRONTEND_REPO}:latest" \
  -f frontend/Dockerfile frontend/

docker push "${ECR_REGISTRY}/${FRONTEND_REPO}:${IMAGE_TAG}"
docker push "${ECR_REGISTRY}/${FRONTEND_REPO}:latest"

# ------------------------------------------------------------------------------
# 4. Deploy Updated Task Definitions & Scale ECS Fargate Services
# ------------------------------------------------------------------------------
echo -e "\n${CYAN}[4/5] Deploying images to Amazon ECS Fargate (${DESIRED_COUNT} tasks each)...${NC}"
CLUSTER_NAME="${ENV_NAME}-cluster"
BACKEND_SERVICE="${ENV_NAME}-backend-service"
FRONTEND_SERVICE="${ENV_NAME}-frontend-service"

if [ -n "$DB_PASSWORD" ]; then
  aws cloudformation deploy \
    --template-file infra/aws/cloudformation.yml \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --capabilities CAPABILITY_NAMED_IAM \
    --no-fail-on-empty-changeset \
    --parameter-overrides \
      EnvironmentName="$ENV_NAME" \
      CreateNatGateway="$CREATE_NAT_GATEWAY" \
      DBPassword="$DB_PASSWORD" \
      AdminEmail="$ADMIN_EMAIL" \
      AdminPassword="$ADMIN_PASSWORD" \
      CertificateArn="$CERTIFICATE_ARN" \
      FrontendUrl="$FRONTEND_URL" \
      CorsOrigin="$CORS_ORIGIN" \
      BrevoApiKey="$BREVO_API_KEY" \
      BackendImageTag="$IMAGE_TAG" \
      FrontendImageTag="$IMAGE_TAG" \
      DesiredBackendCount="$DESIRED_COUNT" \
      DesiredFrontendCount="$DESIRED_COUNT"
else
  aws ecs update-service --cluster "$CLUSTER_NAME" --service "$BACKEND_SERVICE" --desired-count "$DESIRED_COUNT" --force-new-deployment --region "$AWS_REGION" >/dev/null
  aws ecs update-service --cluster "$CLUSTER_NAME" --service "$FRONTEND_SERVICE" --desired-count "$DESIRED_COUNT" --force-new-deployment --region "$AWS_REGION" >/dev/null
fi

echo "Waiting for ECS services to reach steady state..."
aws ecs wait services-stable \
  --cluster "$CLUSTER_NAME" \
  --services "$BACKEND_SERVICE" "$FRONTEND_SERVICE" \
  --region "$AWS_REGION"

# ------------------------------------------------------------------------------
# 5. Post-Deployment Endpoint Verification
# ------------------------------------------------------------------------------
SERVICE_URL=$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='ServiceUrl'].OutputValue" \
  --output text)

echo -e "\n${CYAN}[5/5] Verifying live AWS endpoint: ${SERVICE_URL}${NC}"
./scripts/verify-deployment.sh --url "$SERVICE_URL"

echo -e "\n${GREEN}==============================================================================${NC}"
echo -e "${GREEN}        ServiceOps AWS Production Deployment Completed Successfully!          ${NC}"
echo -e "${GREEN}        Live URL: ${SERVICE_URL}                                              ${NC}"
echo -e "${GREEN}==============================================================================${NC}\n"
