# Owned by the data team. Predates the security review.

resource "aws_nat_gateway" "legacy" {
  count         = 3
  allocation_id = "eipalloc-0123456789abcdef0"
  subnet_id     = "subnet-0123456789abcdef0"
}

resource "aws_s3_bucket" "downloads" {
  bucket = "legacy-downloads"
  acl    = "public-read"
  tags = {
    Team = "data"
  }
}

resource "aws_security_group" "jump" {
  name = "jump"

  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_policy" "admin" {
  name   = "admin"
  policy = <<-EOT
    {
      "Version": "2012-10-17",
      "Statement": [
        { "Effect": "Allow", "Action": "*", "Resource": "*" }
      ]
    }
  EOT
}

resource "aws_db_instance" "reports" {
  identifier          = "reports"
  engine              = "postgres"
  instance_class      = "db.m5.2xlarge"
  multi_az            = true
  publicly_accessible = true
  storage_encrypted   = false
}
